// SPDX-License-Identifier: Apache-2.0
// Ticking and finishing a run by hand: POST /api/v1/runs/{runId}/checklist and /finish.

import { untold } from '@grantgate/words/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { asIfSent } from './rate-limit.fixtures.ts'
import {
    appFor,
    approver,
    clock,
    exec,
    grant,
    ids,
    person,
    post,
    publish,
    requester,
    rows,
    setUp,
    store,
    tearDown
} from './run-decision.fixtures.ts'
import {
    deliver,
    log,
    logs,
    queuedFor,
    queuedRun,
    run,
    startProviders,
    tokens
} from './run-dispatch-job.fixtures.ts'
import { readResultMode } from './run-dispatch-snapshot.ts'
import type { RunWorkRouteOptions } from './run-work-routes.ts'

vi.mock('./rate-limit.ts', async (original) =>
    (await import('./rate-limit.fixtures.ts')).watchedRateLimit(original)
)

beforeEach(async () => {
    await setUp()
    await startProviders()
})
afterEach(tearDown)

const items = [
    { id: 'login', text: 'Log in as {{ release.tag }}' },
    { id: 'pay', text: 'Make a test payment' },
    { id: 'note', text: 'Write down the build number', required: false }
]
const action = (config: object = {}, more: object = {}) => ({
    executor: { kind: 'manual.checklist', config: { items, ...config } },
    lock: { scope: 'release' },
    result: { mode: 'manual', timeout: '45m' },
    ...more
})

/** A checklist run that the dispatch job has started. */
async function running(config: object = {}, more: object = {}) {
    const runId = await queuedRun(action(config, more))
    await deliver()
    expect(await run(runId)).toMatchObject({ status: 'running' })
    return runId
}

interface Options {
    work?: Partial<RunWorkRouteOptions['store']>
    /** Whether the run callbacks are mounted too, as in a composition. */
    callbacks?: boolean
}

function app({ work = {}, callbacks = false }: Options = {}) {
    const runs = {
        results: store,
        tokens,
        clock: { now: () => store.databaseTime() },
        onResultIssue: () => {},
        resultMode: ({ orgId, id }: { orgId: string; id: string }) => readResultMode(store, { orgId }, id)
    }
    return appFor(
        { runWork: { store: { ...store, ...work }, clock, log }, runDecisions: { store, clock, ids, log } },
        callbacks ? { runs } : {}
    )
}

interface Answer {
    http: number
    code?: string
    detail?: string
    run?: { status: string }
    checklist?: { done: number; total: number; items: { id: string; checked: boolean }[] }
    missing?: unknown
}
/** Refusals only a caller of the API can meet, which have no id, and those of the sign-in, not yet worded. */
const UNWORDED = [
    'Run has no checklist',
    'Invalid tick',
    'Run is not finished by hand',
    'Invalid request',
    'Two kinds of credentials',
    'Body too large',
    'Not signed in'
]
const read = async (response: Response | Promise<Response>): Promise<Answer> => {
    const got = await response
    const body = (await got.json()) as { title?: string }
    // Whatever else is refused here, a person at the run page can meet: it names what it says.
    if (got.status >= 400 && !UNWORDED.includes(body.title ?? '')) expect(untold(body)).toEqual([])
    return { http: got.status, ...(body as object) }
}
const tick = (user: string, runId: string, itemId = 'login', checked = true, options?: Options) =>
    read(post(app(options), user, `/${runId}/checklist`, { itemId, checked }))
const finish = (user: string, runId: string, body: object = { status: 'succeeded' }, options?: Options) =>
    read(post(app(options), user, `/${runId}/finish`, body))

const tickAll = async (runId: string, ...which: string[]) => {
    for (const itemId of which) expect(await tick(requester, runId, itemId)).toMatchObject({ http: 200 })
}
/** What ticks and finishes left in the run's history. */
const workEvents = () =>
    rows(`SELECT type, actor FROM run_event
        WHERE type = 'checklist_item' OR to_status IN ('succeeded', 'failed') ORDER BY rowid`)

/** A member of the organization with the given role on the project. */
async function member(...roles: Parameters<typeof grant>[1]) {
    const user = person('member')
    if (roles.length) await grant(user, roles)
    return user
}

describe('POST /api/v1/runs/{runId}/checklist', () => {
    it('ticks an item, saying who did and when, and answers the progress', async () => {
        const runId = await running()

        const answered = await tick(requester, runId)

        expect(answered).toMatchObject({ http: 200, run: { status: 'running' } })
        expect(answered.checklist).toEqual({
            done: 1,
            total: 3,
            items: [
                {
                    id: 'login',
                    text: 'Log in as v1.2.0',
                    required: true,
                    checked: true,
                    by: `user:${requester}`,
                    at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/)
                },
                { id: 'pay', text: 'Make a test payment', required: true, checked: false },
                { id: 'note', text: 'Write down the build number', required: false, checked: false }
            ]
        })
        expect(workEvents()).toMatchObject([{ type: 'checklist_item', actor: `user:${requester}` }])
    })

    it('keeps the ticks of two people, and records nothing for what is already so', async () => {
        const runId = await running()

        await tick(requester, runId, 'login')
        await tick(approver, runId, 'pay')
        const again = await tick(approver, runId, 'login')
        const unticked = await tick(approver, runId, 'note', false)

        expect(again.checklist?.items[0]).toMatchObject({ checked: true, by: `user:${requester}` })
        expect(unticked).toMatchObject({ http: 200, checklist: { done: 2 } })
        expect(workEvents()).toHaveLength(2)
        expect(await tick(approver, runId, 'login', false)).toMatchObject({ checklist: { done: 1 } })
        expect(workEvents()).toHaveLength(3)
    })

    it('lets those who may run the action work on it, by default', async () => {
        const runId = await running()

        expect(await tick(await member('deployer'), runId)).toMatchObject({ http: 200 })
        // Approvers and viewers do not run actions.
        for (const role of ['approver', 'viewer'] as const) {
            const answered = await tick(await member(role), runId, 'pay')
            expect(answered).toMatchObject({ http: 403, code: 'auth.forbidden' })
            expect(answered.detail).toContain('who may run the action')
            expect(answered.run).toBeUndefined()
        }
        expect(workEvents()).toHaveLength(1)
    })

    it('lets a listed role work on it, whether or not it may run the action', async () => {
        const runId = await running({ completedBy: ['approver'] })
        const deployer = await member('deployer')

        expect(await tick(await member('approver'), runId)).toMatchObject({ http: 200 })
        // An organization admin counts as a project admin, and so as an approver.
        expect(await tick(approver, runId, 'pay')).toMatchObject({ http: 200 })
        const answered = await tick(deployer, runId, 'note')
        expect(answered).toMatchObject({ http: 403, code: 'auth.forbidden' })
        expect(answered.detail).toContain('with the role approver')
    })

    it('lets only the requester work on it, when the action says so', async () => {
        const runId = await running({ completedBy: 'requester' })

        expect(await tick(approver, runId)).toMatchObject({ http: 403, code: 'auth.forbidden' })
        expect((await tick(approver, runId)).detail).toContain('who asked for this run')
        expect(await tick(requester, runId)).toMatchObject({ http: 200 })
    })

    it('judges who may run the action from what is published now', async () => {
        const runId = await running()
        const deployer = await member('deployer')
        await publish({ action: action({}, { guards: { run: { roles: ['project_admin'] } } }) })

        expect(await tick(deployer, runId)).toMatchObject({ http: 403 })
        await publish({ action: { id: 'other', label: 'Other' } })
        const gone = await tick(requester, runId)
        expect(gone).toMatchObject({ http: 403, code: 'auth.forbidden' })
        expect(gone.detail).toContain('no longer in the published configuration')
    })

    it('knows no run of another organization, and none for a person who is not signed in', async () => {
        const runId = await running()
        const outsider = person('owner', { org: ids.next() })

        expect(await tick(outsider, runId)).toMatchObject({ http: 404, code: 'not_found' })
        expect(await tick(requester, ids.next())).toMatchObject({ http: 404, code: 'not_found' })
        expect(await tick(requester, 'nothing')).toMatchObject({ http: 404, code: 'not_found' })
        const unsigned = await post(app(), undefined, `/${runId}/checklist`, {
            itemId: 'login',
            checked: true
        })
        expect(unsigned.status).toBe(401)
    })

    it('refuses a request from another origin, or with a body that is not a tick', async () => {
        const runId = await running()
        const path = `/${runId}/checklist`
        const tickIt = { itemId: 'login', checked: true }

        const foreign = await post(app(), requester, path, tickIt, { origin: 'https://evil.example' })
        expect(foreign.status).toBe(403)
        for (const body of [
            '',
            {},
            { itemId: 'login' },
            { ...tickIt, by: 'user:x' },
            { ...tickIt, itemId: '' }
        ])
            expect(await read(post(app(), requester, path, body))).toMatchObject({
                http: 422,
                code: 'validation.failed'
            })
        const huge = await read(post(app(), requester, path, ' '.repeat(70_000)))
        expect(huge).toMatchObject({ http: 413, code: 'request.too_large' })
        expect(workEvents()).toEqual([])
    })

    it('refuses an item that the checklist does not have', async () => {
        const runId = await running()

        for (const itemId of ['logout', '__proto__', 'constructor'])
            expect(await tick(requester, runId, itemId)).toMatchObject({
                http: 422,
                code: 'validation.failed'
            })
        expect(workEvents()).toEqual([])
    })

    it('refuses a run that has not started, or has ended', async () => {
        const queued = await queuedRun(action())
        expect(await tick(requester, queued)).toMatchObject({
            http: 409,
            code: 'run.invalid_transition',
            run: { status: 'queued' }
        })

        await deliver()
        exec("UPDATE run SET status = 'failed'")
        expect(await tick(requester, queued)).toMatchObject({
            http: 409,
            code: 'run.invalid_transition',
            run: { status: 'failed' }
        })
    })

    it('takes a tick past the time limit, while nothing has ended the run', async () => {
        const runId = await running()
        exec("UPDATE run SET timeout_at = '2000-01-01T00:00:00.000Z'")

        expect(await tick(requester, runId, 'pay')).toMatchObject({ http: 200 })
    })

    it('takes ticks on a run that was running when its project was archived, which can then succeed', async () => {
        const runId = await running()
        exec('UPDATE project SET archived_at = ?', new Date().toISOString())

        expect(await tick(requester, runId, 'login')).toMatchObject({ http: 200 })
        expect(await tick(requester, runId, 'pay')).toMatchObject({ http: 200 })
        expect(await finish(requester, runId)).toMatchObject({ http: 200, run: { status: 'succeeded' } })
    })

    it('refuses a run of another kind, which has no checklist', async () => {
        const runId = await queuedFor('http', { result: { mode: 'manual', timeout: '45m' } })
        await deliver()

        expect(await tick(requester, runId)).toMatchObject({ http: 409, code: 'run.not_checklist' })
    })

    it('refuses a run that may or may not have been sent', async () => {
        const runId = await running()
        exec('UPDATE run SET dispatch_uncertain = 1')

        expect(await tick(requester, runId)).toMatchObject({ http: 409, code: 'run.invalid_transition' })
    })
})

describe('a write that cannot be judged or confirmed', () => {
    const busy = () => Object.assign(new Error('the database is busy'), { code: 'run.busy' })

    it('tries again when the database is busy, then says nothing was recorded', async () => {
        const runId = await running()
        let tries = 0
        const work = {
            commitChecklistTick: async () => {
                tries += 1
                throw busy()
            }
        }

        const answered = await tick(requester, runId, 'login', true, { work })

        expect(answered).toMatchObject({ http: 503, code: 'run.busy' })
        expect(tries).toBe(3)
        expect(workEvents()).toEqual([])
    })

    it('judges again after stale evidence', async () => {
        const runId = await running()
        let tries = 0
        const work: Options['work'] = {
            commitChecklistTick: (scope, input) => {
                tries += 1
                return tries === 1 ? Promise.resolve('stale') : store.commitChecklistTick(scope, input)
            }
        }

        const answered = await tick(requester, runId, 'login', true, { work })

        expect(answered).toMatchObject({ http: 200, checklist: { done: 1 } })
        expect(tries).toBe(2)
    })

    it('says so when it cannot tell whether it wrote, and logs no detail of the error', async () => {
        const runId = await running()
        const work = {
            commitChecklistTick: async () => {
                throw new Error('secret-detail-9b2e')
            }
        }

        const answered = await tick(requester, runId, 'login', true, { work })

        expect(answered).toMatchObject({ http: 503, code: 'run.write_unconfirmed' })
        expect(JSON.stringify([answered, logs])).not.toContain('secret-detail-9b2e')
    })

    it('logs the code of a write that the database failed, and nothing it said', async () => {
        const runId = await running()
        exec(`CREATE TRIGGER refuse_events BEFORE INSERT ON run_event
            BEGIN SELECT RAISE(ABORT, 'secret-detail-9b2e'); END`)

        expect(await tick(requester, runId)).toMatchObject({ http: 503, code: 'run.write_unconfirmed' })

        expect(logs).toContainEqual({
            message: 'a write on a run failed with an unknown outcome',
            fields: { runId, code: 'SQLITE_CONSTRAINT_TRIGGER', errorName: 'Error' }
        })
        expect(JSON.stringify(logs)).not.toContain('secret-detail-9b2e')
    })

    it('says the write is recorded when only the run cannot be read after it', async () => {
        const runId = await running()
        let written = false
        const work: Options['work'] = {
            commitChecklistTick: async (scope, input) => {
                const outcome = await store.commitChecklistTick(scope, input)
                written = true
                return outcome
            },
            getRunDetail: async (id) => {
                if (written) throw new Error('down')
                return store.getRunDetail(id)
            }
        }

        const answered = await tick(requester, runId, 'login', true, { work })

        expect(answered).toMatchObject({ http: 503, code: 'run.work_recorded' })
        expect(workEvents()).toHaveLength(1)
    })

    it('refuses when the evidence cannot be read', async () => {
        const runId = await running()
        const work = {
            getRunDetail: async () => {
                throw new Error('down')
            }
        }

        expect(await tick(requester, runId, 'login', true, { work })).toMatchObject({
            http: 503,
            code: 'run.snapshot_unavailable'
        })
    })

    it('answers only so many a minute for one person', async () => {
        const runId = await running()
        const limited = app()
        const ask = (body: unknown) => read(post(limited, requester, `/${runId}/checklist`, body))
        const tickIt = { itemId: 'login', checked: true }

        // The limit is counted before the body is read: a wrong one counts, and costs no reading.
        expect((await asIfSent(119, () => ask('not json'))).http).toBe(422)
        expect((await ask(tickIt)).http).toBe(200)
        expect(await ask(tickIt)).toMatchObject({ http: 429, code: 'rate_limited' })
    })
})

describe('POST /api/v1/runs/{runId}/finish with a session', () => {
    it('refuses success while required items are not ticked, naming them', async () => {
        const runId = await running()
        await tickAll(runId, 'login', 'note')

        const refused = await finish(requester, runId)

        expect(refused).toMatchObject({
            http: 409,
            code: 'run.checklist_incomplete',
            missing: [{ id: 'pay', text: 'Make a test payment' }]
        })
        expect(refused.detail).toContain('`pay`')
        expect(await run(runId)).toMatchObject({ status: 'running' })
    })

    it('succeeds once every required item is ticked, and ends the run once', async () => {
        const runId = await running()
        await tickAll(runId, 'login', 'pay')

        const finished = await finish(approver, runId, { status: 'succeeded', note: '  All good  ' })

        expect(finished).toMatchObject({
            http: 200,
            run: { status: 'succeeded' },
            checklist: { done: 2, total: 3 }
        })
        expect(rows("SELECT actor, payload FROM run_event WHERE to_status = 'succeeded'")).toMatchObject([
            { actor: `user:${approver}`, payload: expect.stringContaining('"All good"') }
        ])
        // The same answer again, for one whose first answer was lost.
        expect(await finish(approver, runId)).toMatchObject({ http: 200, run: { status: 'succeeded' } })
        expect(await finish(approver, runId, { status: 'failed' })).toMatchObject({
            http: 409,
            code: 'run.invalid_transition'
        })
        expect(rows("SELECT id FROM run_event WHERE to_status IN ('succeeded','failed')")).toHaveLength(1)
    })

    it('needs no ticks to fail, or to succeed where the action does not require them all', async () => {
        const failing = await running()
        expect(await finish(requester, failing, { status: 'failed' })).toMatchObject({
            http: 200,
            run: { status: 'failed' }
        })

        const lenient = await running({ requireAllRequired: false })
        expect(await finish(requester, lenient)).toMatchObject({
            http: 200,
            run: { status: 'succeeded' }
        })
    })

    it('lets a project admin end it as failed for a requester who is away, but not tick it or succeed', async () => {
        const runId = await running({ completedBy: 'requester' })
        const admin = await member('project_admin')

        for (const who of [admin, approver]) {
            const refused = await finish(who, runId)
            expect(refused).toMatchObject({ http: 403, code: 'auth.forbidden' })
            expect(refused.detail).toContain('A project admin can always finish it as failed.')
            expect(await tick(who, runId)).toMatchObject({ http: 403 })
        }
        expect(await finish(admin, runId, { status: 'failed' })).toMatchObject({
            http: 200,
            run: { status: 'failed' }
        })
        expect(workEvents()).toEqual([{ type: 'status_changed', actor: `user:${admin}` }])
        // The same answer again.
        expect(await finish(admin, runId, { status: 'failed' })).toMatchObject({ http: 200 })
    })

    it('counts an organization admin as a project admin for that', async () => {
        const runId = await running({ completedBy: 'requester' })

        expect(await finish(approver, runId, { status: 'failed' })).toMatchObject({ http: 200 })
    })

    it('gives a role the list does not name no way to end it', async () => {
        const runId = await running({ completedBy: ['approver'] })
        const deployer = await member('deployer')

        for (const status of ['succeeded', 'failed'])
            expect(await finish(deployer, runId, { status })).toMatchObject({
                http: 403,
                code: 'auth.forbidden'
            })
        expect(await run(runId)).toMatchObject({ status: 'running' })
    })

    it('lets a project admin end it as failed once its action is no longer published', async () => {
        const runId = await running()
        const [admin, deployer] = [await member('project_admin'), await member('deployer')]
        await publish({ action: { id: 'other', label: 'Other' } })

        expect(await finish(deployer, runId, { status: 'failed' })).toMatchObject({ http: 403 })
        expect(await finish(admin, runId)).toMatchObject({ http: 403 })
        expect(await finish(admin, runId, { status: 'failed' })).toMatchObject({
            http: 200,
            run: { status: 'failed' }
        })
    })

    it('cuts a note that hiding a credential made longer than a note may be', async () => {
        const runId = await running()
        const credential = 'xoxb-0123456789'
        const note = `${'x'.repeat(2000 - credential.length - 1)} ${credential}`

        expect(await finish(requester, runId, { status: 'failed', note })).toMatchObject({ http: 200 })

        const [kept] = rows("SELECT payload FROM run_event WHERE to_status = 'failed'")
        const said = (JSON.parse(kept?.payload as string) as { note: string }).note
        expect(said).toHaveLength(2000)
        expect(said).toContain('[REDACTED:')
        expect(said).not.toContain(credential)
    })

    it('takes a note of 2,000 characters that are each two UTF-16 units', async () => {
        const runId = await running()
        const note = '😀'.repeat(2000)

        expect(await finish(requester, runId, { status: 'failed', note })).toMatchObject({ http: 200 })

        expect(rows("SELECT payload FROM run_event WHERE to_status = 'failed'")).toMatchObject([
            { payload: JSON.stringify({ note }) }
        ])
    })

    it('keeps no secret that a note carries', async () => {
        const runId = await running()
        const token = `ghp_${'a1B2'.repeat(9)}`

        await finish(requester, runId, { status: 'failed', note: `used ${token} by mistake` })

        const kept = JSON.stringify(rows('SELECT * FROM run_event'))
        expect(kept).toContain('by mistake')
        expect(kept).not.toContain(token)
    })

    it('refuses a body that is not a result', async () => {
        const runId = await running()

        for (const body of [
            {},
            { status: 'cancelled' },
            { status: 'failed', note: '' },
            { status: 'failed', note: 'x'.repeat(2001) },
            { status: 'failed', note: 'a\u0000b' },
            { status: 'failed', links: [] }
        ])
            expect(await finish(requester, runId, body)).toMatchObject({
                http: 422,
                code: 'validation.failed'
            })
        expect(await run(runId)).toMatchObject({ status: 'running' })
    })

    it('finishes a run of another kind whose result mode is manual, by whoever may run it', async () => {
        const runId = await queuedFor('http', { result: { mode: 'manual', timeout: '45m' } })
        expect(await finish(requester, runId)).toMatchObject({
            http: 409,
            code: 'run.invalid_transition',
            run: { status: 'queued' }
        })
        await deliver()

        expect(await tick(requester, runId)).toMatchObject({ http: 409, code: 'run.not_checklist' })
        expect(await finish(await member('viewer'), runId)).toMatchObject({ http: 403 })
        const finished = await finish(await member('deployer'), runId)
        expect(finished).toMatchObject({ http: 200, run: { status: 'succeeded' } })
        expect(finished.checklist).toBeUndefined()
    })

    it.each([
        ['github', 'provider_status'],
        ['github', 'callback'],
        ['http', 'callback']
    ] as const)(
        'refuses a %s run of result mode %s, which only its sender reports',
        async (provider, mode) => {
            const runId = await queuedFor(provider, { result: { mode } })
            await deliver()
            expect(await run(runId)).toMatchObject({ status: 'running' })

            expect(await finish(requester, runId)).toMatchObject({ http: 409, code: 'run.not_manual' })
            expect(await finish(requester, runId, { status: 'failed' })).toMatchObject({ http: 409 })
            expect(await run(runId)).toMatchObject({ status: 'running' })
        }
    )

    it('refuses a run that may or may not have been sent', async () => {
        const runId = await running()
        exec('UPDATE run SET dispatch_uncertain = 1')

        expect(await finish(requester, runId, { status: 'failed' })).toMatchObject({
            http: 409,
            code: 'run.invalid_transition'
        })
    })

    it('is taken past the time limit', async () => {
        const runId = await running({ items: [items[1]] })
        exec("UPDATE run SET timeout_at = '2000-01-01T00:00:00.000Z'")
        await tickAll(runId, 'pay')

        expect(await finish(requester, runId)).toMatchObject({ http: 200, run: { status: 'succeeded' } })
    })

    it('is taken in an archived project, so that the run and its lock can end', async () => {
        const runId = await running()
        exec('UPDATE project SET archived_at = ?', new Date().toISOString())

        expect(await finish(requester, runId, { status: 'failed' })).toMatchObject({
            http: 200,
            run: { status: 'failed' }
        })
    })
})

describe('the two credentials of a finish', () => {
    const runToken = { authorization: 'Bearer grant_run_1111111111111111111111111111111111111111111' }

    it('refuses a request that brings both, and ends nothing', async () => {
        const runId = await running()

        const both = await read(
            post(app({ callbacks: true }), requester, `/${runId}/finish`, { status: 'failed' }, runToken)
        )

        expect(both).toMatchObject({ http: 400, code: 'auth.ambiguous' })
        expect(await run(runId)).toMatchObject({ status: 'running' })
    })

    it('leaves a request without a session to the run callbacks', async () => {
        const runId = await running()
        const path = `/${runId}/finish`
        const ask = (headers: Record<string, string>) =>
            post(app({ callbacks: true }), undefined, path, { status: 'failed' }, headers)

        const byToken = await ask(runToken)
        expect(byToken.status).toBe(401)
        expect(byToken.headers.get('www-authenticate')).toBe('Bearer')
        // Someone whose session is gone is not told to send a run token.
        const unsigned = await ask({})
        expect(unsigned.headers.get('www-authenticate')).toBeNull()
        expect(await read(unsigned)).toMatchObject({ http: 401, detail: 'Sign in to continue.' })
        // Where the callbacks are not mounted, it is a request that is not signed in.
        const alone = await post(app(), undefined, path, { status: 'failed' }, runToken)
        expect(alone.status).toBe(401)
        expect(await run(runId)).toMatchObject({ status: 'running' })
    })

    it.each([false, true])(
        'answers a signed-in person as ever with the run callbacks mounted: %s',
        async (callbacks) => {
            const runId = await running({ completedBy: 'requester', requireAllRequired: false })
            const server = app({ callbacks })

            // A mistyped path is not one of the callbacks’: it is not asked for a run token.
            const mistyped = await post(server, requester, `/${runId}/aprove`, {})
            expect(mistyped.status).toBe(404)
            expect(mistyped.headers.get('www-authenticate')).toBeNull()
            expect(
                await read(post(server, requester, `/${runId}/finish`, { status: 'failed' }))
            ).toMatchObject({ http: 200, run: { status: 'failed' } })
        }
    )

    it('takes another bearer beside a session as no credential of this path', async () => {
        const runId = await running()
        const other = { authorization: 'Bearer something-else' }

        const answered = await read(
            post(app({ callbacks: true }), requester, `/${runId}/finish`, { status: 'failed' }, other)
        )

        expect(answered).toMatchObject({ http: 200, run: { status: 'failed' } })
    })
})

describe('the wording for a running manual run that was sent to a provider', () => {
    it.each(['approve', 'reject', 'cancel'])('says who can end one that is asked to %s', async (verb) => {
        const runId = await queuedFor('http', { result: { mode: 'manual', timeout: '45m' }, guards: {} })
        await deliver()

        const answered = await read(
            post(app(), approver, `/${runId}/${verb}`, verb === 'reject' ? { comment: 'no' } : {})
        )

        expect(answered).toMatchObject({ http: 409, code: 'run.invalid_transition' })
        expect(answered.detail).toContain('A person finishes this run')
        expect(answered.detail).toContain(
            'someone who may run its action, or a project admin, can finish it as failed'
        )
    })

    it('says to stop another kind in the provider', async () => {
        const runId = await queuedFor('http', { result: { mode: 'callback' }, guards: {} })
        await deliver()

        const answered = await read(post(app(), approver, `/${runId}/cancel`, {}))

        expect(answered.detail).toContain('Stop it in your CI or provider.')
    })
})

describe('the wording for a running checklist', () => {
    it.each(['approve', 'reject', 'cancel'])('says who can end one that is asked to %s', async (verb) => {
        const runId = await running({}, { guards: {} })

        const answered = await read(
            post(app(), approver, `/${runId}/${verb}`, verb === 'reject' ? { comment: 'no' } : {})
        )

        expect(answered).toMatchObject({ http: 409 })
        expect(answered.detail).toContain(
            'someone who may work on this checklist, or a project admin, can finish it as failed'
        )
    })
})
