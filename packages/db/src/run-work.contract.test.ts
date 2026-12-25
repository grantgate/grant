// SPDX-License-Identifier: Apache-2.0
// A person's tick and finish of a running checklist run (.plan/11 §19), on every database.

import {
    diffConfig,
    documentHash,
    type ProjectRole,
    parseConfig,
    projectConfig,
    SCHEMA_VERSION,
    summarizeChanges
} from '@grantgate/config-model'
import { parseVersion, runLocks, versionSortKey } from '@grantgate/core'
import { type SQL, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import { lockWaits } from './pg-lock.fixtures.ts'
import type { PgDb } from './pg-store.ts'
import { RunIdUnusableError } from './run-decision.ts'
import type { EvaluatedFinish, EvaluatedRunWork, EvaluatedTick, RunWorkStore } from './run-work.ts'
import type { GuardedCallbackResultStore, Store } from './store.ts'

const orgId = `a${ids.next().slice(1)}`
const scope = { orgId }
const version = parseVersion('v1.0.0', { scheme: 'semver' })
if (!version) throw new Error('test tag is not valid semver')

const renderedText = { instructions: 'Check the build', items: { login: 'Log in' } }

describe.each(harnesses)('work on a checklist run on %s', (dialect, make) => {
    let harness: Harness
    let store: Store & RunWorkStore & GuardedCallbackResultStore
    let projectId: string
    let releaseId: string
    let userId: string
    let runId: string
    /** A deployer of the project, signed in, as the server read them. */
    let work: EvaluatedRunWork
    // biome-ignore lint/suspicious/noExplicitAny: the auth tables are typed per dialect.
    const authDb = () => store.authDatabase.db as any
    const table = (name: string) => store.authDatabase.schema[name] as never
    const execute = (statement: SQL) =>
        dialect === 'postgres' ? authDb().execute(statement) : authDb().run(statement)

    beforeAll(async () => {
        harness = make()
        store = (await harness.open()) as typeof store
        await authDb()
            .insert(table('auth_organization'))
            .values({ id: orgId, name: 'Acme', slug: 'acme', createdAt: clock.now() })
    })
    afterAll(async () => {
        await store.close()
        await harness.dispose()
    })

    const setRoles = (roles: ProjectRole[], expiresAt: Date | null = null) =>
        store.setProjectRoles(scope, {
            projectId,
            userId,
            roles,
            expiresAt,
            ids: roles.map(() => ids.next()),
            by: 'user:admin',
            now: clock.now()
        })

    /** A run of the project that is running, keeping `executorState`. */
    async function runningRun(executorState: Record<string, unknown> = { items: {}, renderedText }) {
        const id = ids.next()
        const now = clock.now()
        const target = { projectId, releaseId, actionId: 'check', environmentId: null }
        const created = await store.createRun({
            id,
            orgId,
            ...target,
            ...runLocks({ scope: 'none' }, target),
            status: 'queued',
            actorId: `user:${userId}`,
            source: 'web',
            now
        })
        expect(created).toMatchObject({ created: true })
        const timeoutAt = new Date(now.getTime() + 3_600_000)
        const patch = { executorState, startedAt: now, timeoutAt, nextReconcileAt: timeoutAt }
        expect(await store.transition({ id, from: ['queued'], to: 'running', now, patch })).toBe(true)
        return id
    }

    beforeEach(async () => {
        projectId = ids.next()
        releaseId = ids.next()
        userId = ids.next()
        const revisionId = ids.next()
        const now = clock.now()
        await authDb()
            .insert(table('auth_user'))
            .values({
                id: userId,
                name: 'Alice',
                email: `${userId}@acme.test`,
                createdAt: now,
                updatedAt: now
            })
        await authDb()
            .insert(table('auth_member'))
            .values({ id: ids.next(), organizationId: orgId, userId, role: 'member', createdAt: now })
        const slug = `web-${projectId.slice(0, 8)}`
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
        const draft = { id: revisionId, document: config, schemaVersion: SCHEMA_VERSION, authorId: 'alice' }
        await store.createProject({ id: projectId, orgId, slug, name: 'Web', now, draft })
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
            publishedBy: 'alice',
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
        await setRoles(['deployer'])
        const signedIn = (await store.databaseTime()).getTime() - 60_000
        const session = {
            sessionId: ids.next(),
            userId,
            createdAt: new Date(signedIn),
            validUntil: signedIn + 3_600_000
        }
        await authDb()
            .insert(table('auth_session'))
            .values({
                id: session.sessionId,
                token: session.sessionId,
                userId,
                activeOrganizationId: orgId,
                createdAt: session.createdAt,
                updatedAt: session.createdAt,
                expiresAt: new Date(session.validUntil)
            })
        runId = await runningRun()
        work = {
            runId,
            projectId,
            publishedRevisionId: revisionId,
            session,
            access: { userId, orgRole: 'member', verifiedEmail: null, roles: ['deployer'] }
        }
    })

    async function read(id = runId) {
        const run = await store.getRunDetail(id)
        if (!run) throw new Error('the run is gone')
        return run
    }
    /** The events after the one that started the run. */
    const events = async () =>
        (await store.listRunEvents(runId)).filter(({ toStatus }) => toStatus !== 'running')
    const items = async () => (await read()).executorState?.items as Record<string, unknown>
    const tick = (itemId: string, checked = true, patch: Partial<EvaluatedTick> = {}, org = scope) =>
        store.commitChecklistTick(org, { ...work, itemId, checked, ...patch })
    const finish = async (patch: Partial<EvaluatedFinish> = {}, org = scope) =>
        store.commitRunFinish(org, {
            ...work,
            runVersion: (await read(patch.runId)).version,
            to: 'succeeded',
            note: null,
            ...patch
        })
    /** Another writer may hold the project for a moment: the answer then is to send it again. */
    async function sent<T>(write: () => Promise<T>): Promise<T> {
        for (let attempt = 1; ; attempt++) {
            try {
                return await write()
            } catch (error) {
                if ((error as { code?: string }).code !== 'run.busy' || attempt === 20) throw error
            }
        }
    }

    it('records who ticked an item and when, beside what else the run keeps', async () => {
        const before = await read()

        expect(await tick('login')).toBe('recorded')

        const after = await read()
        expect(after).toMatchObject({ status: 'running', version: before.version + 1 })
        expect(after.executorState).toEqual({
            items: { login: { by: `user:${userId}`, at: expect.any(String) } },
            renderedText
        })
        const [event, ...more] = await events()
        expect(more).toEqual([])
        expect(event).toMatchObject({
            type: 'checklist_item',
            actor: `user:${userId}`,
            payload: { itemId: 'login', checked: true }
        })
        expect(after.executorState).toMatchObject({
            items: { login: { at: event?.createdAt.toISOString() } }
        })
    })

    it('keeps both of two ticks made at once', async () => {
        const outcomes = await Promise.all([sent(() => tick('login')), sent(() => tick('note'))])

        expect(outcomes).toEqual(['recorded', 'recorded'])
        expect(Object.keys(await items()).sort()).toEqual(['login', 'note'])
        expect(await events()).toHaveLength(2)
    })

    it('writes nothing when the item already is as asked', async () => {
        await tick('login')
        const { version: ticked } = await read()

        expect(await tick('login')).toBe('unchanged')
        expect(await tick('note', false)).toBe('unchanged')

        expect((await read()).version).toBe(ticked)
        expect(await events()).toHaveLength(1)
    })

    it('unticks an item, leaving the others', async () => {
        await tick('login')
        await tick('note')

        expect(await tick('login', false)).toBe('recorded')

        expect(Object.keys(await items())).toEqual(['note'])
        expect((await events()).at(-1)).toMatchObject({ payload: { itemId: 'login', checked: false } })
    })

    // An id is a key, never part of a JSON path.
    it('takes any item id as it is', async () => {
        const odd = ['a.b', 'x"y', 'c\\d', '$.items', 'constructor', '0', 'é 😀', "it's"]

        for (const id of odd) expect(await tick(id)).toBe('recorded')
        for (const id of odd) expect(await tick(id)).toBe('unchanged')

        expect(Object.keys(await items()).sort()).toEqual([...odd].sort())
        for (const id of odd) expect(await tick(id, false)).toBe('recorded')
        expect(await items()).toEqual({})
    })

    const refused: [string, () => unknown, (Partial<EvaluatedRunWork> | undefined)?, typeof scope?][] = [
        [
            'the run has ended',
            () => store.transition({ id: runId, from: ['running'], to: 'failed', now: clock.now() })
        ],
        [
            'the run is marked as possibly sent',
            () =>
                store.transition({
                    id: runId,
                    from: ['running'],
                    to: 'running',
                    now: clock.now(),
                    patch: { dispatchUncertain: true }
                })
        ],
        ['the session ended', () => execute(sql`DELETE FROM auth_session WHERE user_id = ${userId}`)],
        ['their role was taken', () => setRoles([])],
        ['their role ran out', () => setRoles(['deployer'], new Date('2000-01-01T00:00:00Z'))],
        ['their roles grew', () => setRoles(['deployer', 'approver'])],
        [
            'their organization role changed',
            () => execute(sql`UPDATE auth_member SET role = 'admin' WHERE user_id = ${userId}`)
        ],
        ['they left the organization', () => execute(sql`DELETE FROM auth_member WHERE user_id = ${userId}`)],
        ['another revision was published', () => {}, { publishedRevisionId: ids.next() }],
        ['the run is named under another project', () => {}, { projectId: ids.next() }],
        ['another organization asks', () => {}, undefined, { orgId: ids.next() }]
    ]

    it.each(refused)('writes nothing once %s', async (_case, meanwhile, patch, org) => {
        await meanwhile()
        const before = await read()

        expect(await tick('login', true, patch, org)).toBe('stale')
        expect(await finish(patch, org)).toBe(false)

        expect(await read()).toEqual(before)
        expect((await events()).filter(({ actor }) => actor === `user:${userId}`)).toEqual([])
    })

    const past = new Date('2000-01-01T00:00:00Z')
    const move = (to: 'running' | 'timed_out', id = runId) =>
        store.transition({ id, from: ['running'], to, now: clock.now(), patch: { timeoutAt: past } })

    // What a person says beats a time limit that nothing has acted on yet.
    it('takes a tick and a finish past the time limit, until the run is ended for it', async () => {
        await move('running')

        expect(await tick('login')).toBe('recorded')
        expect(await finish()).toBe(true)

        const ended = await runningRun()
        await move('timed_out', ended)

        expect(await tick('login', true, { runId: ended })).toBe('stale')
        expect(await finish({ runId: ended })).toBe(false)
        expect(await read(ended)).toMatchObject({ status: 'timed_out' })
    })

    // What was started may be finished.
    it('takes ticks and ends a run that was running when its project was archived', async () => {
        await move('running')
        await execute(sql`UPDATE project SET archived_at = created_at WHERE id = ${projectId}`)

        expect(await tick('login')).toBe('recorded')
        expect(await tick('login', false)).toBe('recorded')

        expect(await finish()).toBe(true)
        expect(await read()).toMatchObject({ status: 'succeeded' })
    })

    // PostgreSQL reads who the person is once more after the write, and waits for no other writer for long.
    describe.runIf(dialect === 'postgres')('on PostgreSQL alone', () => {
        const locks = lockWaits(() => (store.authDatabase.db as PgDb).$client)

        it.each([
            ['the session ends', 'UPDATE auth_session SET expires_at = created_at'],
            ['their role goes', 'DELETE FROM role_binding']
        ])('keeps nothing when %s while it is written', async (_case, breaks) => {
            const before = await read()
            await execute(
                sql.raw(`CREATE FUNCTION break_work() RETURNS trigger LANGUAGE plpgsql
                    AS $$ BEGIN ${breaks}; RETURN NEW; END; $$`)
            )
            try {
                await execute(
                    sql.raw(`CREATE TRIGGER break_work AFTER INSERT ON run_event
                        FOR EACH ROW EXECUTE FUNCTION break_work()`)
                )
                expect(await tick('login')).toBe('stale')
                expect(await finish()).toBe(false)
            } finally {
                await execute(sql`DROP TRIGGER IF EXISTS break_work ON run_event`)
                await execute(sql`DROP FUNCTION break_work()`)
            }
            expect(await read()).toEqual(before)
            expect(await events()).toEqual([])
            expect(await tick('login')).toBe('recorded')
        })

        it.each(['project', 'run'] as const)(
            'answers run.busy, with nothing written, while another writer holds the %s',
            async (held) => {
                const holder = await locks.connect()
                if (held === 'project') await locks.holdRunLock(holder, projectId)
                else {
                    await holder.client.query('BEGIN')
                    await holder.client.query('SELECT id FROM run WHERE id = $1 FOR UPDATE', [runId])
                }
                const before = await read()

                await expect(tick('login')).rejects.toMatchObject({ code: 'run.busy' })
                await expect(finish()).rejects.toMatchObject({ code: 'run.busy' })

                expect(await read()).toEqual(before)
                expect(await events()).toEqual([])
                await holder.client.query('ROLLBACK')
                expect(await tick('login')).toBe('recorded')
            }
        )
    })

    it('ticks nothing on a run that keeps no checklist', async () => {
        const other = await runningRun({ statusCheck: {} })

        expect(await tick('login', true, { runId: other })).toBe('stale')

        expect((await read(other)).executorState).toEqual({ statusCheck: {} })
    })

    it('ends a run as the person says it went, with their note', async () => {
        await tick('login')
        const before = await read()

        expect(await finish({ note: 'All good' })).toBe(true)

        const after = await read()
        expect(after).toMatchObject({
            status: 'succeeded',
            version: before.version + 1,
            result: { conclusion: 'succeeded', note: 'All good' },
            executorState: before.executorState,
            nextReconcileAt: null,
            finishedAt: expect.any(Date)
        })
        expect((await events()).at(-1)).toMatchObject({
            type: 'status_changed',
            fromStatus: 'running',
            toStatus: 'succeeded',
            actor: `user:${userId}`,
            payload: { note: 'All good' }
        })
        expect(await finish({ to: 'failed' })).toBe(false)
        expect(await tick('note')).toBe('stale')
    })

    it('ends one as failed without a note', async () => {
        expect(await finish({ to: 'failed' })).toBe(true)

        expect(await read()).toMatchObject({ status: 'failed', result: { conclusion: 'failed' } })
        expect((await events()).at(-1)).toMatchObject({ toStatus: 'failed', payload: {} })
    })

    // What a success was judged from must still be what the run holds.
    it('does not end a run written since it was read', async () => {
        await tick('login')
        const { version: judged } = await read()
        await tick('login', false)

        expect(await finish({ runVersion: judged })).toBe(false)

        expect(await read()).toMatchObject({ status: 'running' })
    })

    it('says an account id is one it cannot use, not that what was read is stale', async () => {
        const before = await read()
        const session = { ...work.session, userId: 'imported-account' }

        await expect(tick('login', true, { session })).rejects.toThrow(RunIdUnusableError)
        await expect(finish({ session })).rejects.toThrow(RunIdUnusableError)
        // A session id that is no UUID keeps its answer.
        const misnamed = { ...work.session, sessionId: 'not-a-session' }
        expect(await tick('login', true, { session: misnamed })).toBe('stale')
        expect(await finish({ session: misnamed })).toBe(false)

        expect(await read()).toEqual(before)
    })

    it('refuses what could never be stored', async () => {
        const before = await read()

        for (const id of ['', 'a\u0000', '\uD800']) expect(await tick(id)).toBe('stale')
        for (const note of ['', '  ', 'x'.repeat(2001), 'a\u0000']) expect(await finish({ note })).toBe(false)
        expect(await finish({ to: 'cancelled' as 'failed' })).toBe(false)

        expect(await read()).toEqual(before)
    })
})
