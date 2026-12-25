// SPDX-License-Identifier: Apache-2.0
// Working through a run's checklist: POST /api/v1/runs/{runId}/checklist.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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
import { deliver, log, logs, queuedFor, queuedRun, run, startProviders } from './run-dispatch-job.fixtures.ts'
import type { RunWorkRouteOptions } from './run-work-routes.ts'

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
}

function app({ work = {} }: Options = {}) {
    return appFor({ runWork: { store: { ...store, ...work }, clock, log } })
}

interface Answer {
    http: number
    code?: string
    detail?: string
    run?: { status: string }
    checklist?: { done: number; total: number; items: { id: string; checked: boolean }[] }
}
const read = async (response: Response | Promise<Response>): Promise<Answer> => {
    const got = await response
    return { http: got.status, ...((await got.json()) as object) }
}
const tick = (user: string, runId: string, itemId = 'login', checked = true, options?: Options) =>
    read(post(app(options), user, `/${runId}/checklist`, { itemId, checked }))

/** What ticks left in the run's history. */
const workEvents = () =>
    rows("SELECT type, actor FROM run_event WHERE type = 'checklist_item' ORDER BY rowid")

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

    it('refuses a tick in an archived project', async () => {
        const runId = await running()
        exec('UPDATE project SET archived_at = ?', new Date().toISOString())

        const refused = await tick(requester, runId)
        expect(refused).toMatchObject({ http: 409, code: 'project.archived' })
        expect(refused.detail).toContain('archived project')
        expect(workEvents()).toEqual([])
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
        for (let n = 0; n < 119; n++) expect((await ask('not json')).http).toBe(422)
        expect((await ask(tickIt)).http).toBe(200)
        expect(await ask(tickIt)).toMatchObject({ http: 429, code: 'rate_limited' })
    })
})
