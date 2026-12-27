// SPDX-License-Identifier: Apache-2.0
// Listing and reading runs: the same scenarios on SQLite, D1 and Postgres.

import { type SQL, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import type { PgDb } from './pg-store.ts'
import type { ActiveRuns, RunListQuery } from './run-reads.ts'
import type { SqliteDb } from './sqlite-store.ts'
import type { NewRun, Store } from './store.ts'

describe.each(harnesses)('reading runs on %s', (_dialect, make) => {
    let harness: Harness
    let store: Store
    let orgId: string
    let projectId: string
    let releaseId: string
    const scope = () => ({ orgId })

    const execute = async (statement: SQL) => {
        const { db, provider } = store.authDatabase
        await (provider === 'pg' ? (db as PgDb).execute(statement) : (db as SqliteDb).run(statement))
    }
    const now = () => clock.now().toISOString()

    const account = async (name: string) => {
        const id = ids.next()
        await execute(sql`INSERT INTO auth_user (id, name, email, email_verified, created_at, updated_at)
            VALUES (${id}, ${name}, ${`${id}@acme.test`}, TRUE, ${now()}, ${now()})`)
        return id
    }

    const organization = async () => {
        const id = ids.next()
        await execute(sql`INSERT INTO auth_organization (id, name, slug, created_at)
            VALUES (${id}, 'Acme', ${id}, ${now()})`)
        return id
    }

    const project = async (slug: string, org = orgId) => {
        const id = ids.next()
        await store.createProject({ id, orgId: org, slug: `${slug}-${id}`, name: slug, now: clock.now() })
        return id
    }

    const release = async (inProject = projectId, tag = 'v1.4.0', org = orgId) => {
        const id = ids.next()
        await execute(sql`INSERT INTO release
            (id, org_id, project_id, release_type_id, tag, version, version_sort, commit_sha, status, source,
             revision, config_revision_id, announced_by, created_at, updated_at)
            VALUES (${id}, ${org}, ${inProject}, 'app', ${tag}, ${JSON.stringify({ raw: tag.slice(1) })}, 'a',
                    'abc123', 'ready', 'api', 2, ${ids.next()}, 'token:t', ${now()}, ${now()})`)
        return id
    }

    /** A run admitted a second after the one before. */
    const run = async (over: Partial<NewRun> = {}) => {
        const id = ids.next()
        clock.advance(1_000)
        expect(
            await store.createRun({
                id,
                orgId,
                projectId,
                releaseId,
                actionId: 'ship',
                environmentId: null,
                status: 'awaiting_approval',
                actorId: `user:${ids.next()}`,
                source: 'web',
                lockKey: null,
                envKey: null,
                envExclusive: false,
                now: clock.now(),
                ...over
            })
        ).toMatchObject({ created: true })
        // A run that waits has a deadline, which is what the index of the waiting runs holds.
        await execute(
            sql`UPDATE run SET expires_at = ${now()} WHERE id = ${id} AND status = 'awaiting_approval'`
        )
        return id
    }

    const vote = (
        runId: string,
        approverId: string,
        over: { kind?: string; decision?: string; comment?: string; org?: string } = {}
    ) => {
        clock.advance(1_000)
        return execute(sql`INSERT INTO approval
            (id, org_id, subject_type, subject_id, kind, decision, approver_id, comment, source, created_at)
            VALUES (${ids.next()}, ${over.org ?? orgId}, 'run', ${runId}, ${over.kind ?? 'standard'},
                    ${over.decision ?? 'approved'}, ${approverId}, ${over.comment ?? null}, 'web', ${now()})`)
    }

    const listed = async (query: Partial<RunListQuery> = {}) =>
        (await store.listRuns(scope(), { projectId, limit: 50, ...query } as RunListQuery)).map(
            ({ id }) => id
        )

    /** Every run of the query, a page of one at a time, as a client follows a list. */
    const paged = async (query: Partial<RunListQuery>) => {
        const seen: string[] = []
        let after: { createdAt: Date; id: string } | undefined
        do {
            const page = { projectId, ...query, limit: 1, ...(after && { after }) } as RunListQuery
            const [row] = await store.listRuns(scope(), page)
            if (row) seen.push(row.id)
            after = row
        } while (after && seen.length < 10)
        return seen
    }

    beforeAll(async () => {
        harness = make()
        store = await harness.open()
    })
    afterAll(async () => {
        try {
            await store?.close()
        } finally {
            await harness?.dispose()
        }
    })
    beforeEach(async () => {
        orgId = await organization()
        projectId = await project('web')
        releaseId = await release()
    })

    it('lists the runs of a release that a report can be about, newest first', async () => {
        const sent = async (over: Partial<NewRun> = {}) => {
            const id = await run({ status: 'queued', ...over })
            await execute(sql`UPDATE run SET callback_token_hash = 'h' WHERE id = ${id}`)
            return id
        }
        const first = await sent()
        const createdFirst = clock.now()
        await run()
        await sent({ releaseId: await release(projectId, 'v2.0.0') })
        const last = await sent()
        const createdLast = clock.now()
        // Nothing is sent for a checklist: it is listed while it is worked through, and not before or after.
        const unsent = async (status: 'queued' | 'running' | 'succeeded') => {
            const id = await run({ status: 'queued' })
            await execute(sql`UPDATE run SET status = ${status} WHERE id = ${id}`)
            return id
        }
        const worked = await unsent('running')
        const createdWorked = clock.now()
        await unsent('queued')
        await unsent('succeeded')
        const list = (of = releaseId, limit = 10, org = orgId) =>
            store.listReportableRuns({ orgId: org }, of, limit)
        const ids = async (...query: Parameters<typeof list>) => (await list(...query)).map(({ id }) => id)

        expect(await list()).toEqual([
            { id: worked, createdAt: createdWorked },
            { id: last, createdAt: createdLast },
            { id: first, createdAt: createdFirst }
        ])
        expect(await ids(releaseId, 1)).toEqual([worked])
        expect(await ids(releaseId, 10, await organization())).toEqual([])
        expect(await ids('no-release')).toEqual([])
    })

    it('lists the runs that go on in the organization, newest first, but none of an archived project', async () => {
        const other = await project('api')
        const ours = async (status: 'queued' | 'running' | 'succeeded', inProject = projectId) => {
            const itsRelease = inProject === projectId ? releaseId : await release(inProject)
            const id = await run({ status: 'queued', projectId: inProject, releaseId: itsRelease })
            await execute(sql`UPDATE run SET status = ${status} WHERE id = ${id}`)
            return id
        }
        await ours('succeeded')
        const queued = await ours('queued')
        const elsewhere = await ours('running', other)
        const away = await project('old')
        await ours('running', away)
        await store.setProjectArchived(orgId, away, true, clock.now())
        const found = async (org = scope(), limit = 10) =>
            (await store.listActiveRuns(org, limit)).map(({ id }) => id)

        expect(await found()).toEqual([elsewhere, queued])
        expect(await found(scope(), 1)).toEqual([elsewhere])
        expect(await found({ orgId: await organization() })).toEqual([])
    })

    it('reads what goes on from the oldest, and one actor’s alone', async () => {
        const mine = `user:${ids.next()}`
        const first = await run({ status: 'queued', actorId: mine })
        const second = await run({ status: 'queued' })
        const third = await run({ status: 'queued', actorId: mine })
        const found = async (which: ActiveRuns, limit = 10) =>
            (await store.listActiveRuns(scope(), limit, which)).map(({ id }) => id)

        expect(await found({ oldestFirst: true })).toEqual([first, second, third])
        expect(await found({ oldestFirst: true }, 1)).toEqual([first])
        expect(await found({ actorId: mine })).toEqual([third, first])
        expect(await found({ actorId: mine, oldestFirst: true }, 1)).toEqual([first])
        expect(await found({ actorId: 'user:nobody' })).toEqual([])
    })

    it('lists the runs that wait for approval from the longest waiting, none of an archived project', async () => {
        const away = await project('old')
        // The longest waiting of all: left out before the limit, not after it.
        await run({ projectId: away, releaseId: await release(away) })
        await store.setProjectArchived(orgId, away, true, clock.now())
        const here = await run()
        await run({ status: 'queued' })
        const other = await project('api')
        const there = await run({ projectId: other, releaseId: await release(other) })
        const found = async (org = scope(), limit = 10) =>
            (await store.listWaitingRuns(org, limit)).map(({ id }) => id)

        expect(await found()).toEqual([here, there])
        expect(await found(scope(), 1)).toEqual([here])
        expect(await found({ orgId: await organization() })).toEqual([])
    })

    it('gives a person their runs that did not succeed, the longest recorded first', async () => {
        const me = `user:${ids.next()}`
        const before = (minutes: number) => new Date(clock.now().getTime() - minutes * 60_000)
        /** Recorded `minutes` ago, as the provider said it ended `finished` ago. */
        const ended = async (
            status: string,
            minutes: number,
            over: Partial<NewRun> = {},
            finished = minutes
        ) => {
            const id = await run({ actorId: me, status: 'queued', ...over })
            await execute(sql`UPDATE run SET status = ${status}, finished_at = ${before(finished).toISOString()},
                updated_at = ${before(minutes).toISOString()} WHERE id = ${id}`)
            return id
        }
        const refused = await ended('dispatch_failed', 10)
        const failed = await ended('failed', 5)
        const late = await ended('timed_out', 1)
        // Learnt of now, though the provider ended it more than a day ago.
        const heard = await ended('failed', 0, {}, 30 * 60)
        await ended('succeeded', 2)
        await ended('cancelled', 2)
        await ended('failed', 2, { actorId: `user:${ids.next()}` })
        await ended('failed', 25 * 60)
        const away = await project('old')
        await ended('failed', 3, { projectId: away, releaseId: await release(away) })
        await store.setProjectArchived(orgId, away, true, clock.now())
        const since = before(24 * 60)
        const found = async (org = scope(), limit = 10, createdSince = before(38 * 24 * 60)) =>
            (await store.listFailedRunsBy(org, me, { since, createdSince, limit })).map(({ id }) => id)

        expect(await found()).toEqual([refused, failed, late, heard])
        expect(await found(scope(), 2)).toEqual([refused, failed])
        expect(await found(scope(), 10, new Date(clock.now().getTime() + 1))).toEqual([])
        expect(await found({ orgId: await organization() })).toEqual([])
    })

    it('says of each place what succeeded there last and which run was asked for last', async () => {
        const other = await project('api')
        const theirs = await release(other, 'v2.0.0')
        /** A run that ended so, `after` seconds past the hour. */
        const ran = async (over: Partial<NewRun>, status: string, after?: number) => {
            const id = await run(over)
            const at = after === undefined ? null : new Date(clock.now().getTime() + after * 1000)
            await execute(sql`UPDATE run SET status = ${status}, finished_at = ${at?.toISOString() ?? null}
                WHERE id = ${id}`)
            return id
        }
        const staging = { environmentId: 'staging' }
        // Asked for first, and yet the one that ended last.
        const slow = await ran(staging, 'succeeded', 600)
        await ran(staging, 'succeeded', 60)
        const failed = await ran(staging, 'failed', 90)
        const waiting = await run({ environmentId: 'production' })
        const api = await ran({ ...staging, projectId: other, releaseId: theirs }, 'succeeded', 5)
        await run()
        const places = (
            [
                [projectId, 'staging'],
                [projectId, 'production'],
                [projectId, 'never'],
                [other, 'staging']
            ] as const
        ).map(([projectId, environmentId]) => ({ projectId, environmentId }))

        const found = await store.listPlaceRuns(scope(), places)
        const said = Object.fromEntries(
            found.map((each) => [
                `${each.projectId === other ? 'api' : 'web'}/${each.environmentId}`,
                [each.lastSucceeded?.run.id ?? null, each.newest?.id, each.newest?.status]
            ])
        )

        expect(said).toEqual({
            'web/staging': [slow, failed, 'failed'],
            'web/production': [null, waiting, 'awaiting_approval'],
            'api/staging': [api, api, 'succeeded']
        })
        const [last] = found.filter((each) => each.projectId === other)
        expect(last?.lastSucceeded?.release).toEqual({ id: theirs, tag: 'v2.0.0', version: '2.0.0' })
        expect(last?.newest?.createdAt).toBeInstanceOf(Date)
        expect(await store.listPlaceRuns({ orgId: await organization() }, places)).toEqual([])
        expect(await store.listPlaceRuns(scope(), [])).toEqual([])
    })

    it('lists a project’s runs newest first, with its names and approvals counted', async () => {
        const first = await run({ actorId: 'user:alex', environmentId: 'prod' })
        const second = await run()
        await vote(first, await account('Sam'))
        await vote(first, await account('Kim'), { decision: 'rejected' })
        await vote(first, await account('Ana'), { kind: 'break_glass' })
        await vote(second, await account('Lee'))

        const rows = await store.listRuns(scope(), { projectId, limit: 50 })

        expect(rows.map(({ id, number }) => [id, number])).toEqual([
            [second, 2],
            [first, 1]
        ])
        expect(rows[1]).toEqual({
            id: first,
            number: 1,
            status: 'awaiting_approval',
            project: { id: projectId, slug: `web-${projectId}`, name: 'web' },
            actionId: 'ship',
            environmentId: 'prod',
            release: { id: releaseId, tag: 'v1.4.0', version: '1.4.0' },
            releaseRevision: null,
            actorId: 'user:alex',
            source: 'web',
            configRevisionId: null,
            approvalsRequired: 0,
            approvalsGiven: 1,
            dispatchUncertain: false,
            createdAt: expect.any(Date),
            startedAt: null,
            finishedAt: null,
            updatedAt: expect.any(Date),
            expiresAt: expect.any(Date),
            externalRef: null,
            keepsToken: false,
            errorCode: null,
            errorStatus: null,
            reportedBack: false
        })
    })

    it('reads of an ending only whether a token is kept, and its error’s code and status', async () => {
        const read = async (result: object | null, token: string | null = null) => {
            const id = await run()
            const stored = result && JSON.stringify(result)
            await execute(
                sql`UPDATE run SET callback_token_hash = ${token}, result = ${stored} WHERE id = ${id}`
            )
            const [listed] = await store.listRuns(scope(), { projectId, limit: 1 })
            const facts = [listed?.keepsToken, listed?.errorCode, listed?.errorStatus]
            const viewed = await store.viewRun(scope(), { id })
            expect([viewed?.keepsToken, viewed?.errorCode, viewed?.errorStatus]).toEqual(facts)
            return facts
        }
        const none = [false, null, null]

        expect(await read(null)).toEqual(none)
        expect(await read({ conclusion: 'failed', providerStatus: 'completed/failure' })).toEqual(none)
        const error = { code: 'invalid_request', message: 'No.', providerStatus: 422 }
        expect(await read({ error }, 'h')).toEqual([true, 'invalid_request', 422])
        // What is not the object, the text or the number it should be is as none.
        expect(await read({ error: { providerStatus: '422' } })).toEqual(none)
        expect(await read({ error: 'text' })).toEqual(none)
    })

    it('reads whether a report about a run is among its events', async () => {
        const id = await run()
        const event = (type: string) =>
            execute(sql`INSERT INTO run_event (org_id, run_id, type, actor, created_at)
                VALUES (${orgId}, ${id}, ${type}, 'run_token', ${now()})`)
        const read = async () => {
            const [listed] = await store.listRuns(scope(), { projectId, limit: 1 })
            expect((await store.viewRun(scope(), { id }))?.reportedBack).toBe(listed?.reportedBack)
            return listed?.reportedBack
        }

        await event('dispatch_attempt')
        await event('dispatch_result')
        expect(await read()).toBe(false)
        await event('callback_event')
        expect(await read()).toBe(true)

        // What came after a cancellation is kept as a late update, and is as much a report.
        const cancelled = await run()
        await execute(sql`INSERT INTO run_event (org_id, run_id, type, actor, created_at)
            VALUES (${orgId}, ${cancelled}, 'late_update', 'run_token', ${now()})`)
        expect((await store.viewRun(scope(), { id: cancelled }))?.reportedBack).toBe(true)
    })

    it('keeps a run whose release Grant does not have', async () => {
        const gone = ids.next()
        await run({ releaseId: gone })

        const [row] = await store.listRuns(scope(), { projectId, limit: 50 })

        expect(row?.release).toEqual({ id: gone, tag: null, version: null })
    })

    it('pages by creation then id, losing and repeating none', async () => {
        const at = new Date(clock.now().getTime() + 60_000)
        const together = [await run({ now: at }), await run({ now: at }), await run({ now: at })]
        const older = await run({ now: new Date(at.getTime() - 1_000) })
        const newest = await run({ now: new Date(at.getTime() + 1_000) })
        const all = [newest, ...together.toReversed(), older]
        const seen: string[] = []
        let after: { createdAt: Date; id: string } | undefined
        for (let page = 0; page < 4; page++) {
            const rows = await store.listRuns(scope(), { projectId, limit: 2, ...(after && { after }) })
            seen.push(...rows.map(({ id }) => id))
            after = rows.at(-1)
        }

        expect(seen).toEqual(all)
        expect(await listed({ after: { createdAt: at, id: 'no-id' } })).toEqual([])
    })

    it('filters by status, action and environment', async () => {
        const queued = await run({ status: 'queued' })
        const staging = await run({ environmentId: 'staging' })
        const rollback = await run({ actionId: 'rollback', environmentId: 'prod' })

        expect(await listed({ statuses: ['queued'] })).toEqual([queued])
        expect(await listed({ statuses: ['queued', 'awaiting_approval'] })).toHaveLength(3)
        expect(await listed({ actionId: 'rollback' })).toEqual([rollback])
        expect(await listed({ environmentId: 'staging' })).toEqual([staging])
        expect(await listed({ actionId: 'rollback', environmentId: 'staging' })).toEqual([])
        // Text no dialect can be asked for, rather than an error on one and nothing on the others.
        expect(await listed({ actionId: 'ship\u0000' })).toEqual([])
        expect(await listed({ environmentId: 'staging\u0000' })).toEqual([])
    })

    it('filters by release, with the other filters and a page at a time', async () => {
        const second = await release(projectId, 'v2.0.0')
        const first = await run()
        const other = await run({ releaseId: second })
        const last = await run({ status: 'queued' })

        expect(await listed({ releaseId })).toEqual([last, first])
        expect(await listed({ releaseId: second })).toEqual([other])
        expect(await listed({ releaseId: releaseId.toUpperCase() })).toEqual([last, first])
        expect(await listed({ releaseId, statuses: ['queued'] })).toEqual([last])
        expect(await listed({ releaseId, limit: 1 })).toEqual([last])
        const [newest] = await store.listRuns(scope(), { projectId, releaseId, limit: 1 })
        expect(await listed({ releaseId, after: newest as { createdAt: Date; id: string } })).toEqual([first])
    })

    it('keeps the runs of the sources asked for and of who asked, a page at a time', async () => {
        const web = await run({ actorId: 'user:alex', source: 'web' })
        const token = await run({ actorId: 'token:ci', source: 'api', status: 'queued' })
        const chat = await run({ actorId: 'user:alex', source: 'chat' })
        const agent = await run({ actorId: 'user:alex', source: 'agent' })

        expect(await listed({ sources: ['api'] })).toEqual([token])
        expect(await listed({ sources: ['web', 'chat'] })).toEqual([chat, web])
        expect(await listed({ actorId: 'token:ci' })).toEqual([token])
        expect(await listed({ actorId: 'user:alex', sources: ['agent', 'api'] })).toEqual([agent])
        expect(await listed({ actorId: 'user:alex', releaseId })).toEqual([agent, chat, web])
        expect(await listed({ actorId: 'user:alex', statuses: ['queued'] })).toEqual([])
        expect(await listed({ actorId: 'user:nobody' })).toEqual([])
        // Text no dialect can be asked for, as of the other ids.
        expect(await listed({ actorId: 'user:alex\u0000' })).toEqual([])
        expect(await paged({ actorId: 'user:alex' })).toEqual([agent, chat, web])
        expect(await paged({ sources: ['web', 'api', 'agent'] })).toEqual([agent, token, web])
    })

    it('keeps the runs created from a time and before another, a page at a time', async () => {
        const made = async () => ({ id: await run(), createdAt: clock.now() })
        const first = await made()
        const second = await made()
        const third = await made()
        const fourth = await made()
        const [since, until] = [second.createdAt, fourth.createdAt]

        // From `since`, that time too, and before `until`, that time not.
        expect(await listed({ since })).toEqual([fourth.id, third.id, second.id])
        expect(await listed({ until })).toEqual([third.id, second.id, first.id])
        expect(await listed({ since, until })).toEqual([third.id, second.id])
        expect(await listed({ since: new Date(since.getTime() + 1) })).toEqual([fourth.id, third.id])
        expect(await listed({ since, until: since })).toEqual([])
        expect(await paged({ since, until })).toEqual([third.id, second.id])
        // A cursor of a wider list, at `until` or above it, starts at `until`.
        for (const after of [fourth, third]) {
            expect(await listed({ until: third.createdAt, after })).toEqual([second.id, first.id])
        }
        expect(await listed({ until, after: second })).toEqual([first.id])

        const at = new Date(clock.now().getTime() + 60_000)
        const together = [await run({ now: at }), await run({ now: at })]
        expect(await paged({ since: at, until: new Date(at.getTime() + 1) })).toEqual(together.toReversed())
    })

    it('lists who asked for a project’s newest runs, the last to ask first, reading only so far', async () => {
        for (const actorId of ['user:alex', 'user:sam', 'token:ci', 'user:sam']) await run({ actorId })
        const of = (bounds: { look?: number; limit?: number } = {}, inProject = projectId, org = orgId) =>
            store.listRequesters({ orgId: org }, inProject, { look: 100, limit: 50, ...bounds })
        const all = ['user:sam', 'token:ci', 'user:alex']

        expect(await of()).toEqual({ actorIds: all, more: false })
        expect(await of({ look: 4, limit: 3 })).toEqual({ actorIds: all, more: false })
        expect(await of({ limit: 2 })).toEqual({ actorIds: all.slice(0, 2), more: true })
        // Who asked before the runs that are read is not seen, and `more` says so.
        expect(await of({ look: 3 })).toEqual({ actorIds: all.slice(0, 2), more: true })
        const none = { actorIds: [], more: false }
        expect(await of({}, await project('api'))).toEqual(none)
        expect(await of({}, projectId, await organization())).toEqual(none)
        expect(await of({}, 'no-project')).toEqual(none)
    })

    it('finds no run by a release of another project or organization, or by text that names none', async () => {
        await run()
        const api = await project('api')
        await run({ projectId: api, releaseId: await release(api) })
        const elsewhere = await organization()

        expect(await listed({ projectId: api, releaseId })).toEqual([])
        expect(await store.listRuns({ orgId: elsewhere }, { projectId, releaseId, limit: 50 })).toEqual([])
        expect(await listed({ releaseId: ids.next() })).toEqual([])
        // Text no dialect can be asked for, rather than an error on one and nothing on the others.
        expect(await listed({ releaseId: 'no-release' })).toEqual([])
        expect(await listed({ releaseId: `${releaseId}\u0000` })).toEqual([])
    })

    it('lists the runs of every project that wait for approval, and no others', async () => {
        const here = await run()
        await run({ status: 'queued' })
        const other = await project('api')
        const there = await run({ projectId: other, releaseId: await release(other) })
        const elsewhere = await organization()
        const theirs = await project('web', elsewhere)
        await run({ orgId: elsewhere, projectId: theirs })

        const waiting = { statuses: ['awaiting_approval'] } as const
        const rows = await store.listRuns(scope(), { ...waiting, limit: 50 })

        expect(rows.map(({ id }) => id)).toEqual([there, here])
        const after = rows[0] as { createdAt: Date; id: string }
        expect((await store.listRuns(scope(), { ...waiting, limit: 50, after })).map(({ id }) => id)).toEqual(
            [here]
        )
    })

    it('reads nothing of another organization', async () => {
        const id = await run()
        await vote(id, await account('Sam'))
        await store.appendRunEvent(id, { type: 'note', actor: 'system' }, clock.now())
        const other = { orgId: await organization() }

        expect(await store.listRuns(other, { projectId, limit: 50 })).toEqual([])
        expect(await store.listRuns(other, { statuses: ['awaiting_approval'], limit: 50 })).toEqual([])
        expect(await store.viewRun(other, { id })).toBeUndefined()
        expect(await store.viewRun(other, { projectId, number: 1 })).toBeUndefined()
        expect(await store.listRunDecisions(other, id)).toEqual([])
        expect(await store.readRunEvents(other, id, { last: 50 })).toEqual([])
    })

    it('views a run by its id and by its number, with these columns and no others', async () => {
        const id = await run({ actorId: 'user:alex' })
        const at = now()
        await execute(sql`UPDATE run SET
            release_revision = 1, inputs = ${'{"region":"eu"}'}, reason = 'Ship it', timeout_at = ${at},
            external_ref = ${'{"id":"42","url":"https://ci.acme.test/42","data":{"repo":"acme/web"}}'},
            result = ${'{"conclusion":"success","note":"Done"}'}, executor_state = ${'{"ticks":{}}'},
            callback_token_hash = ${'a'.repeat(64)}, lock_key = 'lock', idempotency_key = ${id}
            WHERE id = ${id}`)

        const view = await store.viewRun(scope(), { id })

        expect(view).toEqual({
            id,
            number: 1,
            status: 'awaiting_approval',
            project: { id: projectId, slug: `web-${projectId}`, name: 'web' },
            actionId: 'ship',
            environmentId: null,
            release: { id: releaseId, tag: 'v1.4.0', version: '1.4.0' },
            actorId: 'user:alex',
            source: 'web',
            configRevisionId: null,
            approvalsRequired: 0,
            approvalsGiven: 0,
            dispatchUncertain: false,
            createdAt: expect.any(Date),
            startedAt: null,
            finishedAt: null,
            updatedAt: expect.any(Date),
            expiresAt: expect.any(Date),
            releaseRevision: 1,
            currentReleaseRevision: 2,
            commitSha: 'abc123',
            inputs: { region: 'eu' },
            reason: 'Ship it',
            timeoutAt: new Date(at),
            externalRef: { id: '42', url: 'https://ci.acme.test/42', data: { repo: 'acme/web' } },
            result: { conclusion: 'success', note: 'Done' },
            executorState: { ticks: {} },
            keepsToken: true,
            errorCode: null,
            errorStatus: null,
            reportedBack: false
        })
        expect(await store.viewRun(scope(), { projectId, number: 1 })).toEqual(view)
        expect(await store.viewRun(scope(), { id: id.toUpperCase() })).toEqual(view)
        // A list gives the reference with its row, the connector's own data and all.
        const [row] = await store.listRuns(scope(), { projectId, limit: 1 })
        expect(row?.externalRef).toEqual(view?.externalRef)
        // The build it was admitted for, which is not the release's build now.
        expect(row?.releaseRevision).toBe(1)
    })

    it('finds no run for what cannot name one', async () => {
        await run()

        for (const ref of [
            { id: ids.next() },
            { id: 'nope' },
            { projectId, number: 2 },
            { projectId, number: 0 },
            { projectId, number: 1.5 },
            { projectId, number: 2 ** 31 },
            { projectId: 'nope', number: 1 }
        ])
            expect(await store.viewRun(scope(), ref)).toBeUndefined()
    })

    it('gives a run’s decisions oldest first', async () => {
        const id = await run()
        const sam = await account('Sam')
        const kim = await account('Kim')
        await vote(id, sam, { comment: 'Fine' })
        await vote(id, kim, { decision: 'rejected', comment: 'Not now' })
        await vote(await run(), sam)

        expect(await store.listRunDecisions(scope(), id)).toEqual([
            {
                approverId: sam,
                kind: 'standard',
                decision: 'approved',
                comment: 'Fine',
                source: 'web',
                createdAt: expect.any(Date)
            },
            {
                approverId: kim,
                kind: 'standard',
                decision: 'rejected',
                comment: 'Not now',
                source: 'web',
                createdAt: expect.any(Date)
            }
        ])
    })

    it('reads a run’s latest events, or those after one, oldest first', async () => {
        const id = await run()
        for (const text of ['one', 'two', 'three'])
            await store.appendRunEvent(id, { type: 'note', actor: 'system', payload: { text } }, clock.now())
        const all = await store.listRunEvents(id)
        const textsOf = async (page: Parameters<Store['readRunEvents']>[2]) =>
            (await store.readRunEvents(scope(), id, page)).map(({ payload }) => payload.text)

        expect(await store.readRunEvents(scope(), id, { last: 50 })).toEqual(all)
        expect(await textsOf({ last: 2 })).toEqual(['two', 'three'])
        expect(await textsOf({ after: all.at(-3)?.id as number, limit: 1 })).toEqual(['two'])
        expect(await textsOf({ after: all.at(-1)?.id as number, limit: 50 })).toEqual([])
        expect(await textsOf({ after: 0, limit: 50 })).toHaveLength(all.length)
        expect(await textsOf({ after: -1, limit: 50 })).toEqual([])
        expect(await textsOf({ after: 1.5, limit: 50 })).toEqual([])
    })

    it('reads the change that last brought a run to a status, however many events came after', async () => {
        const id = await run()
        const changed = (toStatus: 'running' | 'cancelled', actor: string) =>
            store.appendRunEvent(id, { type: 'status_changed', toStatus, actor }, clock.now())

        await changed('cancelled', 'user:first')
        await changed('running', 'run_token')
        await changed('cancelled', 'user:last')
        for (let at = 0; at < 60; at++)
            await store.appendRunEvent(id, { type: 'note', actor: 'system', payload: {} }, clock.now())

        expect(await store.readStatusChange(scope(), id, 'cancelled')).toMatchObject({
            actor: 'user:last',
            toStatus: 'cancelled'
        })
        expect(await store.readStatusChange(scope(), id, 'succeeded')).toBeUndefined()
        expect(await store.readStatusChange({ orgId: ids.next() }, id, 'cancelled')).toBeUndefined()
        expect(await store.readStatusChange(scope(), 'nope', 'cancelled')).toBeUndefined()
    })

    it('names accounts, however many, and gives no address', async () => {
        const known: string[] = []
        for (let i = 0; i < 101; i++) known.push(await account(`Person ${i}`))

        const names = await store.listUserNames([...known, ...known, ids.next(), 'token:abc'])

        expect(names.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(
            known.map((id, i) => ({ id, name: `Person ${i}` })).toSorted((a, b) => a.id.localeCompare(b.id))
        )
        expect(await store.listUserNames([])).toEqual([])
    })

    it('gives an account’s address only where it has proved it', async () => {
        const proved = await account('Proved')
        const unproved = ids.next()
        await execute(sql`INSERT INTO auth_user (id, name, email, email_verified, created_at, updated_at)
            VALUES (${unproved}, '', ${`${unproved}@acme.test`}, FALSE, ${now()}, ${now()})`)

        const found = await store.listUserIdentities([proved, unproved, proved, ids.next(), 'token:abc'])

        expect(found.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(
            [
                { id: proved, name: 'Proved', email: `${proved}@acme.test` },
                { id: unproved, name: '', email: null }
            ].toSorted((a, b) => a.id.localeCompare(b.id))
        )
        expect(await store.listUserIdentities([])).toEqual([])
    })

    describe('where releases ran', () => {
        const set = (id: string, { status = 'succeeded', build = 2 } = {}) =>
            execute(sql`UPDATE run SET status = ${status}, release_revision = ${build} WHERE id = ${id}`)
        /** In the order the releases are asked about, whatever order they come in. */
        const ran = async (releaseIds: string[], look = 100, org = scope(), of = projectId) =>
            (await store.listNewestRuns(org, of, releaseIds, look)).toSorted(
                (a, b) => releaseIds.indexOf(a.releaseId) - releaseIds.indexOf(b.releaseId)
            )

        it('has each release’s newest run in each environment, and the newest in none', async () => {
            const second = await release(projectId, 'v2.0.0')
            const idle = await release(projectId, 'v3.0.0')
            await set(await run({ environmentId: 'prod' }))
            const staging = await run({ environmentId: 'staging' })
            await set(staging, { status: 'failed' })
            const prod = await run({ environmentId: 'prod' })
            await set(prod)
            await set(await run())
            const nowhere = await run()
            await set(nowhere)
            const waiting = await run({ releaseId: second, environmentId: 'prod' })
            const row = (id: string, number: number, environmentId: string | null, status = 'succeeded') => ({
                id,
                number,
                status,
                environmentId,
                releaseRevision: 2,
                configRevisionId: null
            })

            expect(await ran([releaseId, second, idle])).toEqual([
                {
                    releaseId,
                    runs: [row(nowhere, 5, null), row(prod, 3, 'prod'), row(staging, 2, 'staging', 'failed')],
                    unfinished: false,
                    older: false
                },
                {
                    releaseId: second,
                    runs: [{ ...row(waiting, 6, 'prod', 'awaiting_approval'), releaseRevision: null }],
                    unfinished: true,
                    older: false
                }
            ])
        })

        // As the release's page chooses: a run of another build says nothing of what this one did there.
        it('takes a run of the release’s build over a newer one of another', async () => {
            const mine = await run({ environmentId: 'prod' })
            await set(mine)
            await set(await run({ environmentId: 'prod' }), { build: 1, status: 'running' })
            const earlier = await run({ environmentId: 'staging' })
            await set(earlier, { build: 1 })

            const [found] = await ran([releaseId])

            expect(found?.runs.map(({ id, releaseRevision }) => [id, releaseRevision])).toEqual([
                [earlier, 1],
                [mine, 2]
            ])
            // The one not shown still goes on.
            expect(found?.unfinished).toBe(true)
        })

        it('looks at the newest runs of a release only, and says that there are older ones', async () => {
            const qa = await run({ environmentId: 'qa' })
            const staging = await run({ environmentId: 'staging' })
            await set(await run({ environmentId: 'prod' }))
            const prod = await run({ environmentId: 'prod' })
            await set(prod)
            const found = async (look: number) => {
                const [row] = await ran([releaseId], look)
                return { older: row?.older, unfinished: row?.unfinished, runs: row?.runs.map(({ id }) => id) }
            }

            // One more is read, to know whether anything is left, and it counts for nothing else.
            expect(await found(2)).toEqual({ older: true, unfinished: false, runs: [prod] })
            expect(await found(3)).toEqual({ older: true, unfinished: true, runs: [prod, staging] })
            expect(await found(4)).toEqual({ older: false, unfinished: true, runs: [prod, staging, qa] })
        })

        it('takes a page of releases at once, and nothing of another organization or project', async () => {
            const id = await run({ environmentId: 'prod' })
            const api = await project('api')
            // A run of another project that names this release is none of its own.
            await run({ projectId: api, environmentId: 'staging' })
            const page = [releaseId, ...Array.from({ length: 199 }, () => ids.next())]

            expect((await ran(page)).map(({ runs }) => runs.map((each) => each.id))).toEqual([[id]])
            expect(await ran([releaseId], 100, { orgId: await organization() })).toEqual([])
            expect(await ran([releaseId], 100, scope(), api)).toEqual([])
            expect(await ran([releaseId], 100, { orgId: 'no-organization' })).toEqual([])
            // Text no dialect can be asked for.
            expect(await ran(['no-release', `${releaseId}\u0000`])).toEqual([])
            expect(await ran([])).toEqual([])
        })
    })

    describe('what succeeded last in an environment', () => {
        const at = (day: number) => `2026-12-0${day}T00:00:00.000Z`
        /** A run that came to `status` at `finishedAt`, whenever it was made. */
        const ended = async (
            environmentId: string | null,
            finishedAt: string | null,
            over: Partial<NewRun> = {},
            status = 'succeeded'
        ) => {
            const id = await run({ status: 'queued', environmentId, ...over })
            await execute(
                sql`UPDATE run SET status = ${status}, finished_at = ${finishedAt} WHERE id = ${id}`
            )
            return id
        }
        const succeeded = async (environments: string[], inProject = projectId, org = scope()) =>
            (await store.findLastSucceeded(org, inProject, environments)).toSorted((a, b) =>
                a.environmentId.localeCompare(b.environmentId)
            )

        it('is the run that ended last there, of any release, one for each environment asked about', async () => {
            const second = await release(projectId, 'v2.0.0')
            const later = await ended('production', at(2), { releaseId: second })
            await execute(sql`UPDATE run SET release_revision = 3 WHERE id = ${later}`)
            // Made after it and ended before it, and one that ended after it and failed.
            await ended('production', at(1))
            await ended('production', at(3), {}, 'failed')
            const staging = await ended('staging', at(1))
            await ended('qa', at(5))
            await ended(null, at(5))

            expect(await succeeded(['production', 'staging', 'never'])).toEqual([
                {
                    environmentId: 'production',
                    run: { id: later, number: 1, finishedAt: new Date(at(2)), releaseRevision: 3 },
                    release: { id: second, tag: 'v2.0.0', version: '2.0.0' }
                },
                {
                    environmentId: 'staging',
                    // A run that was admitted without one kept none.
                    run: { id: staging, number: 4, finishedAt: new Date(at(1)), releaseRevision: null },
                    release: { id: releaseId, tag: 'v1.4.0', version: '1.4.0' }
                }
            ])
        })

        it('has the higher number of two that ended at once, and no name for a release Grant lacks', async () => {
            const gone = ids.next()
            await ended('production', at(1))
            const second = await ended('production', at(1), { releaseId: gone })
            // With no time it ended at, it cannot be told to be the last.
            await ended('staging', null)

            expect(await succeeded(['production', 'staging'])).toEqual([
                {
                    environmentId: 'production',
                    run: { id: second, number: 2, finishedAt: new Date(at(1)), releaseRevision: null },
                    release: { id: gone, tag: null, version: null }
                }
            ])
        })

        it('is of the one project of the one organization, and of the environments asked about', async () => {
            const here = await ended('production', at(1))
            const api = await project('api')
            await ended('production', at(9), { projectId: api, releaseId: await release(api) })

            expect((await succeeded(['production'])).map(({ run }) => run.id)).toEqual([here])
            expect(await succeeded(['production'], projectId, { orgId: await organization() })).toEqual([])
            expect(await succeeded(['production'], ids.next())).toEqual([])
            expect(await succeeded(['Production'])).toEqual([])
            expect(await succeeded([])).toEqual([])
        })
    })
})
