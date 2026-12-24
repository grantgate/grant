// SPDX-License-Identifier: Apache-2.0
// Starting a run under freeze windows, freeze dates and business hours, end to end on SQLite.
import type { CreateRunResult } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    answer,
    appFor,
    approver,
    clock,
    exec,
    ids,
    oneApproval,
    orgId,
    people,
    person,
    post,
    publish,
    releaseId,
    requester,
    rev,
    rows,
    type Store,
    scope,
    sessions,
    setUp,
    store,
    tearDown
} from './run-decision.fixtures.ts'

/** A Monday. The freeze date, the recurring freeze and half of the business hours turn on 09:00 and 10:00. */
const monday = (time: string) => new Date(`2026-01-05T${time}Z`)
const holiday = { id: 'd', reason: 'Holiday', start: '2026-01-05T09:00:00Z', end: '2026-01-05T10:00:00Z' }
const weekly = { id: 'w', reason: 'Weekly', cron: '0 9 * * MON', duration: '1h' }
const officeHours = { days: { mon: [['09:00', '17:00']] } }
/** Holds nothing whenever the test runs, but still makes the environment one with a calendar. */
const past = { id: 'p', reason: 'Past', start: '2020-01-01T00:00:00Z', end: '2020-01-02T00:00:00Z' }
const since = (ms: number) => new Date(Date.now() - ms)
const freezeNow = () => ({
    id: 'now',
    reason: 'Release freeze',
    start: since(30_000).toISOString(),
    end: since(-3_600_000).toISOString()
})
const rule = (id: string, when: string, outcomes: object) => ({
    id,
    name: id,
    when,
    // biome-ignore lint/suspicious/noThenProperty: Canonical config field; a rule is not a promise.
    then: outcomes,
    reason: 'Release rule'
})

let windows: unknown[]

/**
 * A database clock that reads `at`. SQLite's own cannot be set, so the store is given a window that holds
 * whenever the test runs, after the evaluated one is noted.
 */
const databaseAt = (at: Date): Partial<Store> => ({
    databaseTime: async () => at,
    createRun: (run, jobs) => {
        const timeWindow = run.admission?.timeWindow
        windows.push(timeWindow)
        const always = timeWindow && { from: 0, until: Number.MAX_SAFE_INTEGER }
        const admission = run.admission && { ...run.admission, timeWindow: always }
        return store.createRun({ ...run, admission }, jobs)
    }
})

const build = (overrides: Partial<Store> = {}, log?: { error(message: string): void }) =>
    appFor({ runStart: { store: { ...store, ...overrides }, clock, ids, log } })

const start = (
    overrides: Partial<Store> = {},
    { user = requester, key = ids.next(), app = build(overrides) } = {}
) => answer(post(app, user, '', request(), { 'idempotency-key': key }))

const govern = (policies: object, { guards = {}, action = {}, rules = [] as object[], project = {} } = {}) =>
    publish({ action: { guards, ...action }, environment: { policies }, rules, project })

const runs = () => rows('SELECT id, status, approvals_required FROM run')
const statusOf = async (id = '') => (await store.getRun(id))?.status
const lastEvent = async (id = '') => (await store.listRunEvents(id)).at(-1)
/** Puts the approval deadline of a waiting run behind the database's clock, which the sweep has not met. */
const overdue = (id = '') => exec('UPDATE run SET expires_at = ? WHERE id = ?', since(1000).toISOString(), id)
const decisions = () => appFor({ runDecisions: { store, clock, ids } })
const decide = (runId = '', verb: 'approve' | 'reject' = 'approve') =>
    answer(post(decisions(), approver, `/${runId}/${verb}`, verb === 'reject' ? { comment: 'No' } : {}))
const jobs = () => rows("SELECT id FROM job WHERE type = 'run.dispatch'")
const stored = () => [runs().length, jobs().length]
/** Frees the lock of every run, leaving the action free to run again. */
const release = () => rows("UPDATE run SET status = 'rejected' RETURNING id")
const admitted = (status: 'queued' | 'awaiting_approval') => ({ http: 201, run: { status } })
const frozen = (freezeReason: string) => ({
    http: 423,
    code: 'run.freeze_active',
    title: 'The environment is frozen',
    detail: 'Start the run again after the freeze ends. Grant cannot override a freeze yet.',
    freezeReason,
    freezeEndsAt: '2026-01-05T10:00:00.000Z'
})
const closed = {
    http: 423,
    code: 'run.freeze_active',
    title: 'Outside business hours',
    detail: 'Start the run again during the business hours of the environment. Grant cannot override them yet.',
    freezeReason: null,
    freezeEndsAt: null
}

const request = () => ({ releaseId, releaseRevision: 1, rev, actionId: 'ship', environmentId: 'staging' })

/** A store that counts its writes, and runs `then` in place of the ones it is given. */
function writes(then: (attempt: number) => Promise<CreateRunResult | undefined> = async () => undefined) {
    const seen: { id: string; job?: string; result: string }[] = []
    const createRun: Store['createRun'] = async (run, jobs) => {
        const result = (await then(seen.length + 1)) ?? (await store.createRun(run, jobs))
        seen.push({ id: run.id, job: jobs?.[0]?.id, result: result.created ? 'created' : result.reason })
        return result
    }
    return { seen, createRun }
}

beforeEach(async () => {
    await setUp()
    windows = []
})

afterEach(tearDown)

describe('POST /api/v1/runs under a calendar', () => {
    it.each([
        ['by date', { freezeDates: [holiday] }, 'Holiday'],
        ['recurring', { freeze: [weekly] }, 'Weekly']
    ])('refuses during a freeze %s only, whatever might open it', async (_how, freeze, reason) => {
        const guards = { freeze: 'break_glass' }
        await govern({ ...freeze, freezeBehavior: 'break_glass' }, { guards })
        for (const time of ['09:00:00', '09:59:59'])
            expect(await start(databaseAt(monday(time)))).toMatchObject(frozen(reason))
        expect(stored()).toEqual([0, 0])
        for (const time of ['08:59:59', '10:00:00']) {
            expect(await start(databaseAt(monday(time)))).toMatchObject(admitted('queued'))
            release()
        }
        // Each write is bounded by the minute its judgement holds for.
        expect(windows).toEqual([
            { from: +monday('08:59:00'), until: +monday('09:00:00') },
            { from: +monday('10:00:00'), until: +monday('10:01:00') }
        ])
    })

    it.each(['block', 'break_glass', 'require_approval'])(
        'applies business hours that say %s outside them',
        async (outside) => {
            await govern({ businessHours: { ...officeHours, outside } })
            const after = await start(databaseAt(monday('17:00:00')))
            expect(after).toMatchObject(
                outside === 'require_approval' ? admitted('awaiting_approval') : closed
            )
            expect(jobs()).toEqual([])
            release()
            expect(await start(databaseAt(monday('16:59:59')))).toMatchObject(admitted('queued'))
            expect(runs().at(-1)).toMatchObject({ approvals_required: 0 })
        }
    )

    it('reads freezes and business hours in the time zone of the project', async () => {
        const policies = { freeze: [weekly], businessHours: officeHours }
        await govern(policies, { project: { timezone: 'Asia/Bangkok' } })
        expect(await start(databaseAt(monday('02:00:00')))).toMatchObject({
            freezeReason: 'Weekly',
            freezeEndsAt: '2026-01-05T03:00:00.000Z'
        })
        expect(await start(databaseAt(monday('10:00:00')))).toMatchObject(closed)
        expect(await start(databaseAt(monday('09:00:00')))).toMatchObject(admitted('queued'))
    })

    it('admits nothing by a calendar it cannot read, before reading it in any condition', async () => {
        const rules = [rule('gate', '!environment.frozen', { disable: ['ship'] })]
        await govern({ freeze: [weekly] }, { rules })
        // No recurring window can be evaluated before the year 1.
        expect(await start(databaseAt(new Date('0000-06-01T00:00:00Z')))).toMatchObject({
            http: 409,
            code: 'run.policy_unavailable',
            detail: 'Ask a Grant administrator to check the calendar of the environment, then try again.'
        })
        expect(stored()).toEqual([0, 0])
    })

    it('records nothing when the database time cannot be read', async () => {
        await govern({ freezeDates: [past] })
        const error = vi.fn()
        const databaseTime = async () => Promise.reject(new Error('down'))
        const failed = await start({}, { app: build({ databaseTime }, { error }) })
        expect(failed).toMatchObject({ http: 503, code: 'run.snapshot_unavailable' })
        expect(error).toHaveBeenCalledWith('database time read for run admission failed')
        expect(stored()).toEqual([0, 0])
    })

    it('reads no database time and sets no window without a calendar policy', async () => {
        const visibleWhen = '!environment.frozen && environment.withinBusinessHours'
        const availability = { releaseTypes: ['web'], environments: ['staging'], visibleWhen }
        await govern({}, { action: { availability } })
        const databaseTime = vi.fn(store.databaseTime)
        const createRun = vi.fn(store.createRun)
        expect(await start({ databaseTime, createRun })).toMatchObject(admitted('queued'))
        expect(databaseTime).not.toHaveBeenCalled()
        expect(createRun.mock.calls[0]?.[0].admission?.timeWindow).toBeUndefined()
    })

    it('shows visibleWhen the freeze and the business hours', async () => {
        const visibleWhen = '!environment.frozen && environment.withinBusinessHours'
        const availability = { releaseTypes: ['web'], environments: ['staging'], visibleWhen }
        const businessHours = { ...officeHours, outside: 'require_approval' }
        await govern({ freezeDates: [holiday], businessHours }, { action: { availability } })
        const hidden = { http: 409, code: 'run.unavailable', reason: 'VISIBLE_WHEN' }
        expect(await start(databaseAt(monday('09:30:00')))).toMatchObject(hidden)
        expect(await start(databaseAt(monday('17:00:00')))).toMatchObject(hidden)
        expect(await start(databaseAt(monday('12:00:00')))).toMatchObject(admitted('queued'))
    })

    it('shows rules the freeze, its reason and the business hours', async () => {
        const rules = [
            rule('frozen', 'environment.frozen && environment.freezeReason == "Holiday"', {
                disable: ['ship']
            }),
            rule('late', '!environment.withinBusinessHours', { warn: ['ship'] })
        ]
        const businessHours = { ...officeHours, outside: 'require_approval' }
        await govern({ freezeDates: [holiday], businessHours }, { rules })
        // The rule is judged before the policy that would refuse the same press.
        expect(await start(databaseAt(monday('09:30:00')))).toMatchObject({ code: 'run.rule_blocked' })
        expect(await start(databaseAt(monday('17:00:00')))).toMatchObject({
            code: 'run.confirm_required',
            warnings: [{ ruleId: 'late' }]
        })
        expect(await start(databaseAt(monday('12:00:00')))).toMatchObject(admitted('queued'))
    })

    const ticket = { key: 'ticket', label: 'Ticket', type: 'text', required: true }
    const failed = { releaseTypes: ['web'], environments: ['staging'], releaseStatuses: ['failed'] }
    it.each([
        ['availability', { action: { availability: failed } }, 'run.unavailable'],
        ['the run list', { guards: { run: { users: ['other@acme.test'] } } }, 'run.not_in_run_list'],
        ['a rule', { rules: [rule('off', 'true', { disable: ['ship'] })] }, 'run.rule_blocked']
    ])('lets no freeze hide the refusal of %s', async (_what, setup, code) => {
        await govern({ freezeDates: [holiday] }, setup)
        expect(await start(databaseAt(monday('09:30:00')))).toMatchObject({ code })
    })

    it.each([
        ['confirmation', { guards: { confirm: 'dialog' } }, 'run.confirm_required'],
        ['step-up', { guards: { stepUp: true } }, 'auth.step_up_required'],
        ['a reason', { guards: { reasonRequired: true } }, 'validation.failed'],
        ['inputs', { action: { inputs: [ticket] } }, 'validation.failed'],
        ['approvers', { guards: { approvals: { required: 3 } } }, 'run.no_eligible_approver']
    ])('refuses a freeze before it asks for %s', async (_what, setup, code) => {
        await govern({ freezeDates: [holiday] }, setup)
        const user = person('owner', { at: since(400_000) })
        expect(await start(databaseAt(monday('09:30:00')), { user })).toMatchObject(frozen('Holiday'))
        expect(await start(databaseAt(monday('10:00:00')), { user })).toMatchObject({ code })
    })

    it.each([
        [0, 1],
        [2, 2]
    ])('asks outside hours for an approval: %i configured, %i needed', async (configured, needed) => {
        person('admin')
        const businessHours = { days: {}, outside: 'require_approval' }
        await govern({ businessHours }, { guards: { approvals: { required: configured } } })
        expect(await start(databaseAt(monday('12:00:00')))).toMatchObject(admitted('awaiting_approval'))
        expect(runs()).toMatchObject([{ approvals_required: needed }])
        expect(jobs()).toEqual([])
    })

    it('refuses outside hours when nobody can give the approval they ask for', async () => {
        const guards = { approve: { users: ['other@acme.test'] } }
        await govern({ businessHours: { ...officeHours, outside: 'require_approval' } }, { guards })
        expect(await start(databaseAt(monday('17:00:00')))).toMatchObject({
            http: 409,
            code: 'run.no_eligible_approver'
        })
        expect(stored()).toEqual([0, 0])
        expect(await start(databaseAt(monday('12:00:00')))).toMatchObject(admitted('queued'))
    })

    it('admits a run under a calendar, which an approver then queues', async () => {
        const businessHours = { days: {}, outside: 'require_approval' }
        await govern({ freezeDates: [past], businessHours })
        const run = await start()
        expect(run).toMatchObject(admitted('awaiting_approval'))
        expect(await decide(run.run?.id)).toMatchObject({ http: 200, run: { status: 'queued' } })
        expect(stored()).toEqual([1, 1])
    })

    it('judges again with new ids when the window closed before the write', async () => {
        await govern({ freezeDates: [past] })
        const databaseTime = vi.fn(store.databaseTime).mockResolvedValueOnce(since(90_000))
        const { seen, createRun } = writes()
        expect(await start({ databaseTime, createRun })).toMatchObject(admitted('queued'))
        // A minute ending between a judgement and its write costs one more of each.
        expect([seen[0]?.result, seen.at(-1)?.result]).toEqual(['outside_window', 'created'])
        expect(new Set(seen.map(({ id }) => id)).size).toBe(seen.length)
        expect(new Set(seen.map(({ job }) => job)).size).toBe(seen.length)
        expect(stored()).toEqual([1, 1])
        expect(jobs()).toEqual([{ id: seen.at(-1)?.job }])
    })

    it('refuses the press when a freeze began while its window closed', async () => {
        await govern({ freezeDates: [freezeNow()] })
        const databaseTime = vi.fn(store.databaseTime).mockResolvedValueOnce(since(90_000))
        const { seen, createRun } = writes()
        expect(await start({ databaseTime, createRun })).toMatchObject({
            http: 423,
            freezeReason: 'Release freeze'
        })
        expect(seen.map(({ result }) => result)).toEqual(['outside_window'])
        expect(stored()).toEqual([0, 0])
    })

    it('gives up after three closed windows, for the same request to try again', async () => {
        await govern({ freezeDates: [past] })
        const { seen, createRun } = writes()
        const key = ids.next()
        const error = vi.fn()
        const app = build({ createRun, databaseTime: async () => since(90_000) }, { error })
        const response = await post(app, requester, '', request(), { 'idempotency-key': key })
        expect(response.headers.get('retry-after')).toBe('1')
        expect(await answer(response)).toMatchObject({ http: 503, code: 'run.outside_window' })
        expect(seen.map(({ result }) => result)).toEqual(Array(3).fill('outside_window'))
        expect(error.mock.calls).toEqual([
            ['gave up on a run admission after its calendar window kept closing']
        ])
        expect(stored()).toEqual([0, 0])
        expect(await start({}, { key })).toMatchObject(admitted('queued'))
    })

    it.each([
        ['session', 'auth.session_changed'],
        ['role', 'auth.forbidden']
    ])('judges nothing again for a %s that changed since the request began', async (what, code) => {
        await govern({ freezeDates: [past] })
        const user = person(what === 'role' ? 'member' : 'owner')
        const binding = { projectId: rows('SELECT id FROM project')[0]?.id as string, userId: user }
        const role = { ...binding, expiresAt: null, by: requester, now: new Date() }
        await store.setProjectRoles(scope, { ...role, roles: ['deployer'], ids: [ids.next()] })
        const { seen, createRun } = writes(async () => {
            if (what === 'session') sessions.set(user, { id: ids.next(), at: new Date() })
            else await store.setProjectRoles({ orgId }, { ...role, roles: [], ids: [] })
            return { created: false, reason: 'outside_window' }
        })
        expect(await start({ createRun }, { user })).toMatchObject({ code })
        expect(seen).toHaveLength(1)
        expect(stored()).toEqual([0, 0])
    })

    it.each([1, 3])('replays a winner that landed by closed window %i', async (window) => {
        await govern({ freezeDates: [past] })
        const key = ids.next()
        let winner: string | undefined
        const { createRun } = writes(async (attempt) => {
            if (attempt === window) winner = (await start({}, { key })).run?.id
            return { created: false, reason: 'outside_window' }
        })
        const error = vi.fn()
        const app = build({ createRun }, { error })
        expect(await start({}, { key, app })).toMatchObject({ http: 200, run: { id: winner } })
        expect(error).not.toHaveBeenCalled()
        expect(stored()).toEqual([1, 1])
    })

    it('says this attempt created no run when access cannot be read again', async () => {
        await govern({ freezeDates: [past] })
        const error = vi.fn()
        const { createRun } = writes(async () => {
            // The next read of the session fails.
            vi.spyOn(people, 'get').mockImplementationOnce(() => {
                throw new Error('down')
            })
            return { created: false, reason: 'outside_window' }
        })
        const app = build({ createRun }, { error })
        const response = await post(app, requester, '', request(), { 'idempotency-key': ids.next() })
        expect(response.headers.get('retry-after')).toBe('1')
        expect(await answer(response)).toMatchObject({
            http: 503,
            code: 'run.snapshot_unavailable',
            detail: expect.stringMatching(
                /^This attempt created no run\..*returns the run if there is one\.$/
            )
        })
        expect(error.mock.calls).toEqual([['access recheck for run admission failed']])
        expect(stored()).toEqual([0, 0])
    })

    const nextRevision = () => govern({ freezeDates: [past] }, { guards: oneApproval })
    const rebuild = async () => {
        const rowVersion = (await store.getRelease(scope, releaseId))?.rowVersion as number
        const update = { id: releaseId, expected: { rowVersion }, set: { revision: 2 }, now: new Date() }
        await store.updateRelease(scope, update, { events: [], jobs: [] })
    }
    const approverLeaves = async () => void exec('DELETE FROM auth_member WHERE user_id = ?', approver)
    it.each([
        ['a new revision is published', nextRevision, 'run.stale_revision'],
        ['the release is rebuilt', rebuild, 'run.stale_revision'],
        ['the only approver leaves', approverLeaves, 'run.no_eligible_approver']
    ])('judges from current state when %s between attempts', async (_what, change, code) => {
        await nextRevision()
        const { seen, createRun } = writes(async () => {
            await change()
            return { created: false, reason: 'outside_window' }
        })
        expect(await start({ createRun })).toMatchObject({ http: 409, code })
        expect(seen).toHaveLength(1)
        expect(stored()).toEqual([0, 0])
    })

    it('judges the calendar anew once it has read the approvers', async () => {
        await govern({ freezeDates: [holiday] }, { guards: oneApproval })
        const databaseTime = vi.fn(async () => monday('09:00:00')).mockResolvedValueOnce(monday('08:59:59'))
        const createRun = vi.fn(store.createRun)
        const listApprovalCandidates = vi.fn(store.listApprovalCandidates)
        const overrides = { databaseTime, createRun, listApprovalCandidates }
        expect(await start(overrides)).toMatchObject(frozen('Holiday'))
        // Once for the requester, once for the approvers, and once for the requester again.
        expect(listApprovalCandidates).toHaveBeenCalledTimes(3)
        expect(databaseTime).toHaveBeenCalledTimes(2)
        expect(createRun).not.toHaveBeenCalled()
    })

    it.each([
        ['lock', {}, 'run.lock_conflict'],
        ['rerun policy', { lock: { scope: 'none' } }, 'run.rerun_not_allowed']
    ])('expires the overdue holder of the %s, but not before its deadline', async (_what, action, code) => {
        await govern({ freezeDates: [past] }, { guards: oneApproval, action })
        const key = ids.next()
        const holder = (await start({}, { key })).run?.id
        expect(await start()).toMatchObject({ http: 409, code })
        expect(await statusOf(holder)).toBe('awaiting_approval')
        overdue(holder)
        expect(await start()).toMatchObject(admitted('awaiting_approval'))
        expect(await start({}, { key })).toMatchObject({ http: 200, run: { id: holder, status: 'expired' } })
        expect(await lastEvent(holder)).toMatchObject({ payload: { reason: 'approval_expired' } })
        expect(jobs()).toEqual([])
    })

    it('judges again, then admits, when its window closed before it could expire an overdue holder', async () => {
        await govern({ freezeDates: [past] }, { guards: oneApproval })
        const holder = (await start()).run?.id
        overdue(holder)
        // Both samples of the first attempt: before it reads the approvers, and after.
        const then = since(90_000)
        const databaseTime = vi.fn(store.databaseTime).mockResolvedValueOnce(then).mockResolvedValueOnce(then)
        const { seen, createRun } = writes()
        expect(await start({ databaseTime, createRun })).toMatchObject(admitted('awaiting_approval'))
        expect([seen[0]?.result, seen.at(-1)?.result]).toEqual(['outside_window', 'created'])
        expect(await statusOf(holder)).toBe('expired')
    })

    it.each([
        ['approve', 'queued', { http: 409, code: 'run.lock_conflict' }],
        ['reject', 'rejected', { http: 201 }]
    ] as const)(
        'leaves a holder alone once a decision to %s it lands before the write',
        async (verb, status, expected) => {
            await govern({ freezeDates: [past] }, { guards: oneApproval })
            const holder = (await start()).run?.id
            const createRun: Store['createRun'] = async (run, jobs) => {
                expect(await decide(holder, verb)).toMatchObject({ run: { status } })
                overdue(holder)
                return store.createRun(run, jobs)
            }
            expect(await start({ createRun })).toMatchObject(expected)
            expect(await statusOf(holder)).toBe(status)
        }
    )

    it('replays an admitted press during a freeze, and one admitted as the freeze refused it', async () => {
        await govern({ freezeDates: [holiday] })
        const [key, raced] = [ids.next(), ids.next()]
        const first = await start(databaseAt(monday('12:00:00')), { key })
        expect(first).toMatchObject(admitted('queued'))
        expect(await start(databaseAt(monday('09:30:00')), { key })).toEqual({ ...first, http: 200 })
        release()
        let winner: string | undefined
        const databaseTime = async () => {
            winner = (await start(databaseAt(monday('12:00:00')), { key: raced })).run?.id
            return monday('09:30:00')
        }
        expect(await start({ databaseTime }, { key: raced })).toMatchObject({
            http: 200,
            run: { id: winner }
        })
        expect(stored()).toEqual([2, 2])
    })
})
