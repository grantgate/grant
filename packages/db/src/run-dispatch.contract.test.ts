// SPDX-License-Identifier: Apache-2.0
// The dispatch claim bound to what was judged (.plan/09 §8.4, 10 §12.1): the same scenarios on SQLite, D1
// and Postgres.

import {
    diffConfig,
    documentHash,
    parseConfig,
    projectConfig,
    type RerunPolicy,
    SCHEMA_VERSION,
    summarizeChanges
} from '@grantgate/config-model'
import { type DispatchEvidence, parseVersion, versionSortKey } from '@grantgate/core'
import Database from 'better-sqlite3'
import { type SQL, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import type { DispatchStateQuery, GuardedCallbackResultStore, NewRun, Store, Transition } from './store.ts'

const orgId = `a${ids.next().slice(1)}`
const scope = { orgId }
const elsewhere = `b${ids.next().slice(1)}`
const version = parseVersion('v1.0.0', { scheme: 'semver' })
if (!version) throw new Error('test tag is not valid semver')

describe.each(harnesses)('dispatch claim on %s', (dialect, make) => {
    let harness: Harness
    let store: Store & GuardedCallbackResultStore
    let projectId: string
    let releaseId: string
    let revisionId: string
    let connectionId: string
    let userId: string
    // biome-ignore lint/suspicious/noExplicitAny: the Drizzle instance and auth tables differ per dialect.
    const rawDb = () => store.authDatabase.db as any
    const table = (name: string) => store.authDatabase.schema[name] as never
    const exec = async (query: SQL) => (dialect === 'postgres' ? rawDb().execute(query) : rawDb().run(query))

    beforeAll(async () => {
        harness = make()
        store = (await harness.open()) as Store & GuardedCallbackResultStore
        await rawDb()
            .insert(table('auth_organization'))
            .values({ id: orgId, name: 'Acme', slug: 'acme', createdAt: clock.now() })
    })

    afterAll(async () => {
        await store.close()
        await harness.dispose()
    })

    async function publish(name: string) {
        const slug = `web-${projectId.slice(0, 8)}`
        const { config, issues } = parseConfig({
            schemaVersion: SCHEMA_VERSION,
            project: { slug, name },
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
        const id = ids.next()
        const current = (await store.getProject(projectId))?.publishedRevisionId ?? null
        await store.openDraft({
            id,
            orgId,
            projectId,
            baseRevisionId: current,
            document: config,
            schemaVersion: SCHEMA_VERSION,
            authorId: 'publisher',
            now: clock.now()
        })
        expect(
            await store.publish({
                id,
                expectedStatus: 'draft',
                expectedVersion: 1,
                document: config,
                documentHash: await documentHash(config),
                schemaVersion: SCHEMA_VERSION,
                changeSummary: summarizeChanges(diffConfig({}, config), undefined, config),
                projections: projectConfig(config),
                project: config.project,
                publishedBy: 'reviewer',
                now: clock.now()
            })
        ).toMatchObject({ published: true })
        return id
    }

    const connect = async (org: string) => {
        const id = ids.next()
        await store.createConnection({
            id,
            orgId: org,
            kind: 'github',
            name: id,
            config: {},
            connectorVersion: '0.0.0',
            createdBy: ids.next(),
            now: clock.now(),
            secrets: []
        })
        return id
    }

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
        await store.createProject({
            id: projectId,
            orgId,
            slug: `web-${projectId.slice(0, 8)}`,
            name: 'Web',
            now
        })
        revisionId = await publish('Web')
        connectionId = await connect(orgId)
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

    /** A queued run of the release that holds no lock, so that others of its target can be admitted. */
    async function admit(rerun: RerunPolicy = 'always', runId = ids.next()) {
        const now = clock.now()
        const run: NewRun = {
            id: runId,
            orgId,
            projectId,
            actionId: 'ship',
            releaseId,
            environmentId: 'staging',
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
                rerun
            }
        }
        expect(await store.createRun(run)).toMatchObject({ created: true })
        return run.id
    }

    const evidence = (changes: Partial<DispatchEvidence> = {}): DispatchEvidence => ({
        orgId,
        projectId,
        releaseId,
        releaseRevision: 1,
        releaseRowVersion: 1,
        actionId: 'ship',
        environmentId: 'staging',
        publishedRevisionId: revisionId,
        rerun: 'always',
        connection: { id: connectionId, rowVersion: 1 },
        ...changes
    })

    const claim = (id: string, bound: Partial<Transition> = {}): Transition => ({
        id,
        from: ['queued'],
        to: 'queued',
        now: clock.now(),
        expectedVersion: 1,
        patch: { dispatchUncertain: true },
        events: [{ type: 'dispatch_attempt', actor: 'system' }],
        evidence: evidence(),
        ...bound
    })

    const expectUnclaimed = async (id: string) => {
        expect(await store.getRunDetail(id)).toMatchObject({
            status: 'queued',
            version: 1,
            dispatchUncertain: false
        })
        expect((await store.listRunEvents(id)).filter((event) => event.type === 'dispatch_attempt')).toEqual(
            []
        )
    }

    const finishAs = async (id: string, to: 'running' | 'succeeded' | 'failed') => {
        expect(await store.transition({ id, from: ['queued'], to, now: clock.now() })).toBe(true)
    }

    it('takes the claim while all that was judged still holds', async () => {
        const id = await admit()

        expect(await store.transition(claim(id))).toBe(true)
        expect(await store.getRunDetail(id)).toMatchObject({ version: 2, dispatchUncertain: true })
        expect(await store.listRunEvents(id)).toMatchObject([{}, { type: 'dispatch_attempt' }])
    })

    it('takes the claim for a run whose executor has no connection', async () => {
        const id = await admit()

        expect(await store.transition(claim(id, { evidence: evidence({ connection: null }) }))).toBe(true)
    })

    it.each<[string, () => Promise<unknown>]>([
        ['another revision was published', () => publish('Web again')],
        [
            'the project was archived',
            () => exec(sql`UPDATE project SET archived_at = created_at WHERE id = ${projectId}`)
        ],
        [
            'the release was written to',
            () =>
                store.updateRelease(
                    scope,
                    {
                        id: releaseId,
                        expected: { rowVersion: 1 },
                        set: { status: 'failed' },
                        now: clock.now()
                    },
                    { events: [], jobs: [] }
                )
        ],
        [
            'the connection was updated',
            () =>
                store.updateConnection(scope, {
                    id: connectionId,
                    expectedRowVersion: 1,
                    config: { owner: 'acme' },
                    movesAddress: false,
                    by: userId,
                    now: clock.now()
                })
        ],
        [
            'the connection was turned off',
            () => exec(sql`UPDATE connection SET status = 'disabled' WHERE id = ${connectionId}`)
        ],
        ['the connection was deleted', () => store.deleteConnection(scope, connectionId)]
    ])('writes nothing when %s after the judgement', async (_case, change) => {
        const id = await admit()
        const judged = claim(id)
        await change()

        expect(await store.transition(judged)).toBe(false)
        await expectUnclaimed(id)
    })

    it.each<[string, () => Promise<Partial<DispatchEvidence>>]>([
        ['another organization', async () => ({ orgId: elsewhere })],
        ['another project', async () => ({ projectId: ids.next() })],
        ['another release', async () => ({ releaseId: ids.next() })],
        ['another release revision', async () => ({ releaseRevision: 2 })],
        ['another release row', async () => ({ releaseRowVersion: 2 })],
        ['another action', async () => ({ actionId: 'other' })],
        ['another environment', async () => ({ environmentId: null })],
        ['another published revision', async () => ({ publishedRevisionId: ids.next() })],
        [
            'another organization’s connection',
            async () => ({ connection: { id: await connect(elsewhere), rowVersion: 1 } })
        ],
        ['another connection version', async () => ({ connection: { id: connectionId, rowVersion: 2 } })],
        ['a revision number no column holds', async () => ({ releaseRevision: 2 ** 31 })],
        ['a row version that is not whole', async () => ({ releaseRowVersion: 1.5 })],
        [
            'a connection version no column holds',
            async () => ({ connection: { id: connectionId, rowVersion: 2 ** 31 } })
        ],
        ['an action id no column holds', async () => ({ actionId: 'ship\u0000' })],
        ['an environment id no column holds', async () => ({ environmentId: '\uD800' })]
    ])('writes nothing for evidence that names %s', async (_case, change) => {
        const id = await admit()

        expect(await store.transition(claim(id, { evidence: evidence(await change()) }))).toBe(false)
        await expectUnclaimed(id)
    })

    it('writes nothing for a release rebuilt since admission, even when its new row is named', async () => {
        const id = await admit()
        const rebuilt = await store.updateRelease(
            scope,
            { id: releaseId, expected: { rowVersion: 1 }, set: { revision: 2 }, now: clock.now() },
            { events: [], jobs: [] }
        )
        expect(rebuilt).toMatchObject({ revision: 2, rowVersion: 2 })

        const judged = claim(id, { evidence: evidence({ releaseRowVersion: 2 }) })
        expect(await store.transition(judged)).toBe(false)
        await expectUnclaimed(id)
    })

    it('refuses a claim under never_after_success once an earlier run reports a late success', async () => {
        const earlier = await admit()
        const id = await admit('never_after_success')
        const judged = claim(id, { evidence: evidence({ rerun: 'never_after_success' }) })
        const query = { runId: id, ...evidence({ rerun: 'never_after_success' }) }
        expect(await store.getDispatchState(scope, query)).toEqual({ archived: false, rerunAllowed: true })
        await finishAs(earlier, 'succeeded')

        expect(await store.getDispatchState(scope, query)).toEqual({ archived: false, rerunAllowed: false })
        expect(await store.transition(judged)).toBe(false)
        await expectUnclaimed(id)
        // The same facts under a policy that allows any rerun.
        expect(await store.transition(claim(id))).toBe(true)
    })

    it.each<[string, 'earlier' | 'later', 'running' | 'succeeded' | 'failed', boolean]>([
        ['an earlier run succeeded late', 'earlier', 'succeeded', false],
        ['an earlier run failed', 'earlier', 'failed', true],
        ['a later run holds a lock', 'later', 'running', false],
        ['a later run succeeded', 'later', 'succeeded', false],
        ['a later run failed', 'later', 'failed', true]
    ])('judges after_failure again when %s', async (_case, order, ending, allowed) => {
        const first = await admit()
        const second = await admit()
        const [other, id] = order === 'earlier' ? [first, second] : [second, first]
        await finishAs(other, ending)
        const judged = claim(id, { evidence: evidence({ rerun: 'after_failure' }) })

        expect(
            await store.getDispatchState(scope, { runId: id, ...evidence({ rerun: 'after_failure' }) })
        ).toEqual({ archived: false, rerunAllowed: allowed })
        expect(await store.transition(judged)).toBe(allowed)
    })

    it('tells whether the project of a run is archived, to its organization only', async () => {
        const id = await admit()
        const query = { runId: id, ...evidence() }

        expect(await store.getDispatchState(scope, query)).toEqual({ archived: false, rerunAllowed: true })
        expect(await store.getDispatchState({ orgId: elsewhere }, query)).toBeUndefined()
        expect(await store.getDispatchState(scope, { ...query, projectId: ids.next() })).toBeUndefined()
        await exec(sql`UPDATE project SET archived_at = created_at WHERE id = ${projectId}`)
        expect(await store.getDispatchState(scope, query)).toEqual({ archived: true, rerunAllowed: true })
    })

    it.each<[string, Partial<DispatchStateQuery>]>([
        ['there is no such run', { runId: ids.next() }],
        ['the run is of another action', { actionId: 'other' }],
        ['the run is of another environment', { environmentId: null }],
        ['the run is of another release', { releaseId: ids.next() }],
        ['the run is of another release revision', { releaseRevision: 2 }],
        ['the run id is none', { runId: 'run-1' }],
        ['the release id is none', { releaseId: 'release-1' }],
        ['the revision number is one no column holds', { releaseRevision: 2 ** 31 }],
        ['the action id is one no column holds', { actionId: 'ship\u0000' }]
    ])('knows nothing of a run when %s', async (_case, change) => {
        const id = await admit('never_after_success')
        const query = { runId: id, ...evidence({ rerun: 'never_after_success' }), ...change }

        expect(await store.getDispatchState(scope, query)).toBeUndefined()
    })

    it.runIf(dialect !== 'postgres')(
        'knows nothing of a stored run whose id is none, as PostgreSQL',
        async () => {
            await admit('always', 'run-1')

            expect(await store.getDispatchState(scope, { runId: 'run-1', ...evidence() })).toBeUndefined()
        }
    )

    // In WAL another writer stops the first write. Under a rollback journal a reader stops COMMIT.
    it.runIf(dialect === 'sqlite').each([
        ['a write', 'wal', 'BEGIN IMMEDIATE'],
        ['COMMIT', 'delete', 'BEGIN; SELECT count(*) FROM run']
    ])('gives up, writing nothing, while another connection blocks %s', async (_at, journal, lock) => {
        const id = await admit()
        const client = rawDb().$client as Database.Database
        const holder = new Database(client.name)
        try {
            client.pragma(`journal_mode = ${journal}`)
            // Answer at once instead of after better-sqlite3's synchronous five seconds.
            client.pragma('busy_timeout = 0')
            holder.exec(lock)

            expect(await store.transition(claim(id))).toBe(false)
            expect(client.inTransaction).toBe(false)
            // A write bound to nothing that was judged still says that it failed.
            await expect(store.transition(claim(id, { evidence: undefined }))).rejects.toThrow()
            holder.exec('ROLLBACK')
            await expectUnclaimed(id)
        } finally {
            holder.close()
            // The other tests share this store.
            client.pragma('busy_timeout = 5000')
            client.pragma('journal_mode = wal')
        }
        expect(await store.transition(claim(id))).toBe(true)
    })

    it('takes a bound claim only inside its window on the database clock', async () => {
        const id = await admit()
        const now = (await store.databaseTime()).getTime()
        for (const timeWindow of [
            { from: now - 60_000, until: now },
            { from: now + 60_000, until: now + 120_000 }
        ]) {
            expect(await store.transition(claim(id, { timeWindow }))).toBe(false)
        }
        await expectUnclaimed(id)

        expect(await store.transition(claim(id, { timeWindow: { from: now, until: now + 60_000 } }))).toBe(
            true
        )
    })

    describe.runIf(dialect === 'postgres')('beside another writer on PostgreSQL', () => {
        const held: (() => Promise<void>)[] = []
        afterEach(async () => {
            for (const release of held.splice(0)) await release()
        })

        /** A second session that takes a lock and keeps it until the test is over. */
        async function hold(query: string, value: string) {
            const client = await (rawDb().$client as Pool).connect()
            held.push(async () => {
                await client.query('ROLLBACK')
                client.release()
            })
            await client.query('BEGIN')
            await client.query(query, [value])
        }

        it.each<[string, string, () => string]>([
            [
                'the project’s run lock',
                `SELECT pg_advisory_xact_lock(hashtextextended('run:' || $1::uuid::text, 0))`,
                () => projectId
            ],
            ['the project', 'SELECT id FROM project WHERE id = $1 FOR UPDATE', () => projectId],
            ['the release', 'SELECT id FROM release WHERE id = $1 FOR UPDATE', () => releaseId],
            ['the connection', 'SELECT id FROM connection WHERE id = $1 FOR UPDATE', () => connectionId]
        ])('gives up, writing nothing, while another writer holds %s', async (_case, query, value) => {
            const id = await admit()
            await hold(query, value())

            expect(await store.transition(claim(id))).toBe(false)
            await expectUnclaimed(id)
        })
    })
})
