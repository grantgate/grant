// SPDX-License-Identifier: Apache-2.0
// Writes held to the runs they were judged by: a run is not admitted, and a claim not taken, once a run of the
// release counts otherwise. The same scenarios on SQLite, D1 and Postgres, and on Postgres the races.

import {
    diffConfig,
    documentHash,
    parseConfig,
    projectConfig,
    SCHEMA_VERSION,
    summarizeChanges
} from '@grantgate/config-model'
import { type DispatchEvidence, parseVersion, versionSortKey } from '@grantgate/core'
import { type SQL, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import { lockWaits } from './pg-lock.fixtures.ts'
import { createPgStore, type PgDb } from './pg-store.ts'
import type { SqliteDb } from './sqlite-store.ts'
import type { NewRun, Store, Transition } from './store.ts'

const orgId = `a${ids.next().slice(1)}`
const version = parseVersion('v1.0.0', { scheme: 'semver' })
if (!version) throw new Error('test tag is not valid semver')

type Seen = NonNullable<DispatchEvidence['deploymentRuns']>

describe.each(harnesses)('writes held to the runs they were judged by on %s', (dialect, make) => {
    let harness: Harness
    let store: Store
    let projectId: string
    let releaseId: string
    let revisionId: string
    let userId: string
    // biome-ignore lint/suspicious/noExplicitAny: the Drizzle instance and auth tables differ per dialect.
    const rawDb = () => store.authDatabase.db as any
    const table = (name: string) => store.authDatabase.schema[name] as never
    const exec = async (query: SQL) =>
        store.authDatabase.provider === 'pg'
            ? (rawDb() as PgDb).execute(query)
            : (rawDb() as SqliteDb).run(query)
    const locks = lockWaits(() => rawDb().$client)

    beforeAll(async () => {
        harness = make()
        store = await harness.open()
        await rawDb()
            .insert(table('auth_organization'))
            .values({ id: orgId, name: 'Acme', slug: `acme-${orgId.slice(-6)}`, createdAt: clock.now() })
    })
    afterAll(async () => {
        await store.close()
        await harness.dispose()
    })

    beforeEach(async () => {
        projectId = ids.next()
        releaseId = ids.next()
        userId = ids.next()
        const now = clock.now()
        await rawDb()
            .insert(table('auth_user'))
            .values({ id: userId, name: 'A', email: `${userId}@acme.test`, createdAt: now, updatedAt: now })
        await rawDb()
            .insert(table('auth_member'))
            .values({ id: ids.next(), organizationId: orgId, userId, role: 'owner', createdAt: now })
        const slug = `web-${projectId.slice(-8)}`
        await store.createProject({ id: projectId, orgId, slug, name: 'Web', now })
        const { config, issues } = parseConfig({
            schemaVersion: SCHEMA_VERSION,
            project: { slug, name: 'Web' },
            environments: [{ id: 'staging', name: 'Staging' }],
            releaseTypes: [
                {
                    id: 'web',
                    name: 'Web',
                    detection: { sources: [{ kind: 'api' }] },
                    matching: { tagPattern: { value: 'v*' } }
                }
            ]
        })
        if (!config) throw new Error(JSON.stringify(issues))
        revisionId = ids.next()
        await store.openDraft({
            id: revisionId,
            orgId,
            projectId,
            baseRevisionId: null,
            document: config,
            schemaVersion: SCHEMA_VERSION,
            authorId: 'publisher',
            now
        })
        const published = await store.publish({
            id: revisionId,
            expectedStatus: 'draft',
            expectedVersion: 1,
            document: config,
            documentHash: await documentHash(config),
            schemaVersion: SCHEMA_VERSION,
            changeSummary: summarizeChanges(diffConfig({}, config), undefined, config),
            projections: projectConfig(config),
            project: config.project,
            publishedBy: 'reviewer',
            now
        })
        expect(published).toMatchObject({ published: true })
        await store.createRelease(
            {
                id: releaseId,
                orgId,
                projectId,
                configRevisionId: revisionId,
                releaseTypeId: 'web',
                tag: 'v1.0.0',
                version,
                versionSort: versionSortKey(version, now),
                commitSha: null,
                ref: null,
                url: null,
                status: 'ready',
                source: 'api',
                fields: {},
                revision: 1,
                announcedBy: 'token:ci',
                readyAt: now,
                createdAt: now
            },
            { events: [], jobs: [] }
        )
    })

    const newRun = (environmentId: string, deploymentRuns?: Seen): NewRun => {
        const now = clock.now()

        return {
            id: ids.next(),
            orgId,
            projectId,
            actionId: 'ship',
            releaseId,
            environmentId,
            lockKey: null,
            envKey: null,
            envExclusive: false,
            status: 'queued',
            actorId: `user:${userId}`,
            source: 'web',
            now,
            admission: {
                configRevisionId: revisionId,
                releaseRevision: 1,
                releaseRowVersion: 1,
                projectAccess: { userId, orgRole: 'owner', verifiedEmail: null, roles: [] },
                clock,
                inputs: {},
                reason: null,
                approvalsRequired: 0,
                expiresAt: null,
                queuedAt: now,
                dispatchAt: now,
                requestHash: ids.next(),
                rerun: 'always',
                ...(deploymentRuns && { deploymentRuns })
            }
        }
    }

    const admit = async (environmentId: string) => {
        const run = newRun(environmentId)
        const created = await store.createRun(run)
        if (!created.created) throw new Error(created.reason)

        return { id: run.id, number: created.run.number }
    }

    const claim = (id: string, deploymentRuns?: Seen): Transition => ({
        id,
        from: ['queued'],
        to: 'queued',
        now: clock.now(),
        expectedVersion: 1,
        patch: { dispatchUncertain: true },
        evidence: {
            orgId,
            projectId,
            releaseId,
            releaseRevision: 1,
            releaseRowVersion: 1,
            actionId: 'ship',
            environmentId: 'production',
            publishedRevisionId: revisionId,
            rerun: 'always',
            connection: null,
            ...(deploymentRuns && { deploymentRuns })
        }
    })

    /** A staging run that is on its way, or has come to `to`; in another environment where one is named. */
    const staging = async (to?: 'running' | 'succeeded' | 'failed', environmentId = 'staging') => {
        const run = await admit(environmentId)
        if (to) {
            const change = { id: run.id, from: ['queued' as const], to, now: clock.now() }
            expect(await store.transition(change)).toBe(true)
        }

        return run
    }

    const refused = { created: false, reason: 'deployments_changed' }

    it('admits a run and takes its claim while the runs stand as they were judged', async () => {
        // One run of each place counts: the last there.
        await staging('failed')
        const going = await staging('running')
        const done = await staging('succeeded', 'qa')
        const seen: Seen = [
            { number: going.number, status: 'running' },
            { number: done.number, status: 'succeeded' }
        ]
        // Neither a run that waits to be sent nor the one that is judged counts.
        await staging()
        const run = newRun('production', seen)

        expect(await store.createRun(run)).toMatchObject({ created: true })
        expect(await store.transition(claim(run.id, seen))).toBe(true)
    })

    it.each<[string, (done: { number: number }) => Promise<Seen>]>([
        ['one was claimed since', async () => []],
        ['one ended otherwise', async (done) => [{ number: done.number, status: 'running' }]],
        [
            'one judged counts no more',
            async (done) => [
                { number: done.number, status: 'succeeded' },
                { number: done.number + 100, status: 'succeeded' }
            ]
        ]
    ])('writes neither a run nor a claim where %s', async (_case, seenFor) => {
        const waiting = await admit('production')
        const seen = await seenFor(await staging('succeeded'))
        const run = newRun('production', seen)

        expect(await store.createRun(run)).toEqual(refused)
        expect(await store.getRunDetail(run.id)).toBeUndefined()
        expect(await store.transition(claim(waiting.id, seen))).toBe(false)
        expect(await store.getRunDetail(waiting.id)).toMatchObject({ version: 1, dispatchUncertain: false })
    })

    it('holds a write to nothing where no condition reads them', async () => {
        await staging('running')
        const run = newRun('production')

        expect(await store.createRun(run)).toMatchObject({ created: true })
        expect(await store.transition(claim(run.id))).toBe(true)
    })

    it('lets a staging run be claimed after the production write, and refuses the next judgement', async () => {
        const run = newRun('production', [])
        expect(await store.createRun(run)).toMatchObject({ created: true })
        expect(await store.transition(claim(run.id, []))).toBe(true)
        const later = await admit('production')

        await staging('running')

        expect(await store.createRun(newRun('production', []))).toEqual(refused)
        expect(await store.transition(claim(later.id, []))).toBe(false)
    })

    describe.runIf(dialect === 'postgres')('a staging claim that is committing', () => {
        /** A staging run claimed in a transaction that holds the run lock and has not committed. */
        const claiming = async () => {
            const run = await staging()
            const holder = await locks.connect()
            await locks.holdRunLock(holder, projectId)
            await holder.client.query(
                `UPDATE run SET dispatch_uncertain = TRUE, callback_token_hash = 'h', version = 2 WHERE id = $1`,
                [run.id]
            )
            const writer = await locks.connect()

            return { holder, writer }
        }

        it('is waited for by the production admission, which then refuses', async () => {
            const { holder, writer } = await claiming()
            const write = locks.start(createPgStore(writer.db).createRun(newRun('production', [])))
            await locks.waitsFor(writer.pid, holder.pid)

            await holder.client.query('COMMIT')

            expect(await write).toEqual(refused)
        })

        it('is waited for by the production claim, which is then not taken', async () => {
            const waiting = await admit('production')
            const { holder, writer } = await claiming()
            const write = locks.start(createPgStore(writer.db).transition(claim(waiting.id, [])))
            await locks.waitsFor(writer.pid, holder.pid)

            await holder.client.query('COMMIT')

            expect(await write).toBe(false)
        })
    })

    it('does not read what another release has run', async () => {
        const other = await staging('running')
        await exec(sql`UPDATE run SET release_id = ${ids.next()} WHERE id = ${other.id}`)

        expect(await store.createRun(newRun('production', []))).toMatchObject({ created: true })
    })
})
