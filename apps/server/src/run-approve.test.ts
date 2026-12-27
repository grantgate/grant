// SPDX-License-Identifier: Apache-2.0
// Approving a run end to end. The cases it shares with rejecting are in run-reject.test.ts.
import type { ReleaseStatus } from '@grantgate/config-model'
import type { RunApprovalDecision } from '@grantgate/core'
import type { RunDecisionStore } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { heldBack, type Person } from './auth.fixtures.ts'
import { asIfSent } from './rate-limit.fixtures.ts'
import {
    answer,
    appFor,
    approver,
    COMMENT,
    clock,
    evaluate,
    exec,
    ids,
    intercept,
    oneApproval,
    people,
    person,
    post,
    projectId,
    publish,
    releaseId,
    requester,
    requestTime,
    rows,
    type Store,
    scope,
    setUp,
    store,
    tearDown,
    votes,
    waiting
} from './run-decision.fixtures.ts'
import type { RunDecisionEvaluation } from './run-decision.ts'

vi.mock('./rate-limit.ts', async (original) =>
    (await import('./rate-limit.fixtures.ts')).watchedRateLimit(original)
)

let app: ReturnType<typeof appFor>

const build = (overrides: Partial<Store> = {}) =>
    appFor({ runDecisions: { store: { ...store, ...overrides }, clock, ids } })
const send = (user: string, runId: string, body: unknown = {}) =>
    answer(post(app, user, `/${runId}/approve`, body))
const reject = (user: string, runId: string) =>
    answer(post(app, user, `/${runId}/reject`, { comment: COMMENT }))
const jobs = () => rows("SELECT * FROM job WHERE type = 'run.dispatch'")
const statusOf = async (runId: string) => (await store.getRun(runId))?.status
const lastEvent = async (runId: string) => (await store.listRunEvents(runId)).at(-1)
const quorumOfTwo = () => publish({ action: { guards: { approvals: { required: 2 } } } })

/** As a newer release or an announce would: the status changes, and the row version rises with it. */
async function releaseIs(status: ReleaseStatus) {
    const rowVersion = (await store.getRelease(scope, releaseId))?.rowVersion as number
    const update = { id: releaseId, expected: { rowVersion }, set: { status }, now: requestTime }
    expect(await store.updateRelease(scope, update, { events: [], jobs: [] })).toMatchObject({ status })
}
/** As when another person's vote lands during a late read. */
const moveRun = async () => {
    exec('UPDATE run SET version = version + 1')
    return undefined
}

/** A run admitted first, then governed by a calendar that admission would judge by the time of the test. */
async function govern(
    policies: object,
    { guards = oneApproval as object, protect = false, project = {} } = {}
) {
    // With `policies` written out both times, so that both publishes resolve the same approval defaults.
    const environment = { protected: protect, policies: {} }
    await publish({ action: { guards }, environment })
    const runId = await waiting()
    await publish({ action: { guards }, environment: { ...environment, policies }, project })
    expect(await statusOf(runId)).toBe('awaiting_approval')
    return runId
}

/** The approval deadline of a run started by the fixtures: a day after admission. */
const deadline = () => new Date(requestTime.getTime() + 86_400_000).toISOString()
/** A Monday in the past, so that nothing has expired or ended by then. */
const monday = (time: string) => new Date(`2026-01-05T${time}Z`)
const judge = (
    runId: string,
    at: Date,
    user = approver,
    decision: RunApprovalDecision = 'approved',
    override: Partial<Store> = {}
) => evaluate(user, runId, decision, { databaseTime: async () => at, ...override })
const refused = (problem: object) => ({ kind: 'refused', problem })
const frozen = (freezeReason: string, freezeEndsAt: string) =>
    refused({ status: 423, code: 'run.freeze_active', freezeReason, freezeEndsAt })
const since = (ms: number) => new Date(Date.now() - ms)
const freezeNow = () => ({
    id: 'now',
    reason: 'Release freeze',
    start: since(30_000).toISOString(),
    end: since(-3_600_000).toISOString()
})
const holiday = { id: 'd', reason: 'Holiday', start: '2026-01-05T09:00:00Z', end: '2026-01-05T10:00:00Z' }
const weekly = { id: 'w', reason: 'Weekly', cron: '0 9 * * MON', duration: '1h' }

/** Holds the first write of two requests until both have judged. */
function together() {
    let writes = 0
    let arrived = () => {}
    const both = new Promise<void>((resolve) => {
        arrived = resolve
    })
    return intercept(async (real) => {
        if (++writes === 2) arrived()
        await both
        return real()
    })
}

beforeEach(async () => {
    await setUp()
    app = build()
})

afterEach(tearDown)

describe('POST /api/v1/runs/{runId}/approve', () => {
    it.each(['approve', 'reject'])(
        'judges the proof the session has once the body is in, however long it is held back: %s',
        async (verb) => {
            await publish({ action: { guards: { ...oneApproval, stepUp: true } } })
            const runId = await waiting()
            const body = heldBack({ comment: COMMENT }, () => {
                ;(people.get(approver) as Person).passkeyAt = null
            })

            const answered = await answer(post(app, approver, `/${runId}/${verb}`, body))

            expect(answered).toMatchObject({ http: 403, code: 'auth.step_up_required' })
            expect(await votes()).toEqual([])
        }
    )

    it('records each vote once and queues the run at the quorum, with one dispatch job due at once', async () => {
        await quorumOfTwo()
        const other = person('admin')
        const runId = await waiting()
        const run = { id: runId, number: 1, status: 'awaiting_approval', version: 2 }
        for (let i = 0; i < 2; i++)
            expect(await send(approver, runId, { comment: COMMENT })).toEqual({ http: 200, run })
        expect(await lastEvent(runId)).toMatchObject({
            type: 'approval',
            actor: `user:${approver}`,
            payload: { decision: 'approved', approvals: 1, required: 2 }
        })
        expect(jobs()).toEqual([])
        const queued = { http: 200, run: { ...run, status: 'queued', version: 3 } }
        for (let i = 0; i < 2; i++) expect(await send(other, runId, '')).toEqual(queued)
        expect(await lastEvent(runId)).toMatchObject({
            type: 'status_changed',
            fromStatus: 'awaiting_approval',
            toStatus: 'queued',
            payload: { approvals: 2, required: 2 }
        })
        expect(await store.listRunEvents(runId)).toHaveLength(3)
        const [stored] = rows('SELECT queued_at, dispatch_at FROM run')
        expect(stored?.queued_at).toBe(stored?.dispatch_at)
        expect(jobs()).toMatchObject([
            { status: 'pending', run_at: stored?.dispatch_at, payload: JSON.stringify({ runId }) }
        ])
        expect(votes()).toMatchObject([
            { approver_id: approver, decision: 'approved', comment: COMMENT },
            { approver_id: other, decision: 'approved', comment: null }
        ])
        // Their approval stands against a rejection.
        expect(await reject(other, runId)).toMatchObject({ http: 409, code: 'approval.duplicate' })
    })

    it('approves nothing in an archived project, and still rejects there', async () => {
        const runId = await waiting()
        await store.setProjectArchived(scope.orgId, projectId, true, requestTime)

        expect(await send(approver, runId)).toMatchObject({ http: 409, code: 'project.archived' })
        expect(await votes()).toEqual([])
        expect(jobs()).toEqual([])
        expect(await reject(approver, runId)).toMatchObject({ http: 200, run: { status: 'rejected' } })
    })

    it('does not count an approver who has left', async () => {
        await quorumOfTwo()
        const [second, third] = [person('admin'), person('admin')]
        const runId = await waiting()
        await send(approver, runId)
        exec('DELETE FROM auth_member WHERE user_id = ?', approver)
        expect(await send(second, runId)).toMatchObject({ run: { status: 'awaiting_approval' } })
        expect(await lastEvent(runId)).toMatchObject({ payload: { approvals: 1 } })
        expect(await send(third, runId)).toMatchObject({ run: { status: 'queued' } })
    })

    it('takes an earlier rejection as final, with the run when it can be read', async () => {
        const runId = await waiting()
        await reject(approver, runId)
        expect(await send(approver, runId)).toMatchObject({
            http: 409,
            code: 'approval.duplicate',
            detail: 'Your rejection was recorded. The run is rejected. If it is still needed, start a new run.',
            run: { status: 'rejected' }
        })
        const getRunDetail = vi.fn().mockImplementationOnce(store.getRunDetail).mockRejectedValue(new Error())
        app = build({ getRunDetail })
        const unread = await send(approver, runId)
        expect(unread).toMatchObject({ http: 409, detail: expect.stringContaining('your rejection stands') })
        expect(unread).not.toHaveProperty('run')
    })

    it.each([
        [2, [200, 200]],
        [1, [200, 409]]
    ])('queues once for two approvals at once of a run that needs %i', async (required, statuses) => {
        if (required === 2) await quorumOfTwo()
        const other = person('admin')
        const runId = await waiting()
        app = build(together())
        const answers = await Promise.all([send(approver, runId), send(other, runId)])
        expect(answers.map(({ http }) => http).sort()).toEqual(statuses)
        const late = answers.find(({ http }) => http === 409)
        if (late) expect(late).toMatchObject({ detail: expect.stringContaining('approved or rejected') })
        expect([await statusOf(runId), votes().length, jobs().length]).toEqual(['queued', required, 1])
    })

    it.each([1, 2])('settles an approval racing a rejection when %i must approve', async (required) => {
        if (required === 2) await quorumOfTwo()
        const other = person('admin')
        const runId = await waiting()
        app = build(together())
        const [approval, veto] = await Promise.all([send(approver, runId), reject(other, runId)])
        // A veto always closes a run that still waits; only a run queued first is past it.
        const status = required === 1 && approval.http === 200 ? 'queued' : 'rejected'
        expect([approval.http, veto.http]).toContain(200)
        expect(veto.http).toBe(status === 'queued' ? 409 : 200)
        expect([await statusOf(runId), jobs().length]).toEqual([status, status === 'queued' ? 1 : 0])
    })

    it.each([
        ['superseded', 'ready again'],
        ['superseded', 'rejected'],
        ['building', 'ready again'],
        ['building', 'rejected']
    ] as const)('queues nothing while the release is %s, and the run can be %s', async (status, then) => {
        await quorumOfTwo()
        const second = person('admin')
        const runId = await waiting()
        await releaseIs(status)
        expect(await send(approver, runId)).toMatchObject({ run: { status: 'awaiting_approval' } })
        expect(await send(second, runId)).toMatchObject({
            http: 409,
            code: 'run.unavailable',
            reason: 'AVAILABILITY',
            detail: `This approval was not recorded, because the action is not available while the release is ${status}. Approve the run again if that changes before its approval deadline at ${deadline()}, or reject it to release its lock.`
        })
        expect([await statusOf(runId), votes().length, jobs().length]).toEqual(['awaiting_approval', 1, 0])
        const getRunApprovalDecision = moveRun
        expect(await evaluate(second, runId, 'approved', { getRunApprovalDecision })).toEqual({
            kind: 'moved'
        })
        if (then === 'rejected') expect(await reject(second, runId)).toMatchObject({ run: { status: then } })
        else {
            await releaseIs('ready')
            expect(await send(second, runId)).toMatchObject({ run: { status: 'queued' } })
        }
    })

    it('records nothing for a release superseded as the approval is written', async () => {
        const runId = await waiting()
        const written: string[] = []
        app = build({
            completeRunApproval: async (org, input) => {
                await releaseIs('superseded')
                const result = await store.completeRunApproval(org, input)
                written.push(result)
                return result
            }
        })
        expect(await send(approver, runId)).toMatchObject({ http: 409, code: 'run.unavailable' })
        expect([written, votes().length, jobs().length]).toEqual([['stale'], 0, 0])
    })

    it('queues a superseded release for an action that is available for one', async () => {
        const releaseStatuses = ['ready', 'superseded']
        const availability = { releaseTypes: ['web'], environments: ['staging'], releaseStatuses }
        await publish({ action: { availability } })
        const runId = await waiting()
        await releaseIs('superseded')
        expect(await send(approver, runId)).toMatchObject({ run: { status: 'queued' } })
    })

    it.each([
        [
            0,
            () =>
                'The run expires before the freeze ends. Reject it to release its lock now; if it is still needed, start a new run after the freeze ends.'
        ],
        [
            -1,
            (at: string) =>
                `Approve the run again after the freeze ends, before its approval deadline at ${at}.`
        ]
    ])('says what a freeze ending %i ms from the approval deadline leaves to do', async (ms, said) => {
        const end = new Date(Date.parse(deadline()) + ms).toISOString()
        const runId = await govern({ freezeDates: [{ ...freezeNow(), end }] })
        const detail = `This approval was not recorded. ${said(deadline())}`
        expect(await send(approver, runId)).toMatchObject({ http: 423, freezeEndsAt: end, detail })
    })

    it.each([
        ['by date', { freezeDates: [holiday] }, 'Holiday'],
        ['recurring', { freeze: [weekly] }, 'Weekly']
    ])('queues nothing during a freeze %s, whatever might open it', async (_how, freeze, reason) => {
        const guards = { ...oneApproval, freeze: 'break_glass' }
        const runId = await govern({ ...freeze, freezeBehavior: 'break_glass' }, { guards })
        const ends = '2026-01-05T10:00:00.000Z'
        expect(await judge(runId, monday('09:59:59'))).toMatchObject(frozen(reason, ends))
        expect(await judge(runId, monday('10:00:00'))).toMatchObject({
            status: 'queued',
            completion: {
                approvals: 1,
                timeWindow: { from: +monday('10:00:00'), until: +monday('10:01:00') },
                rerun: 'after_failure'
            }
        })
    })

    it('records a vote short of the quorum, and a veto, during a freeze', async () => {
        const guards = { approvals: { required: 2 } }
        const other = person('admin')
        const window = freezeNow()
        const runId = await govern({ freezeDates: [window] }, { guards })
        expect(await send(approver, runId)).toMatchObject({ run: { status: 'awaiting_approval' } })
        expect(await send(other, runId)).toMatchObject({
            http: 423,
            code: 'run.freeze_active',
            detail: `This approval was not recorded. Approve the run again after the freeze ends, before its approval deadline at ${deadline()}.`,
            freezeReason: window.reason,
            freezeEndsAt: window.end
        })
        expect(votes()).toHaveLength(1)
        expect(await reject(other, runId)).toMatchObject({ run: { status: 'rejected' } })
    })

    it.each(['block', 'break_glass', 'require_approval'])(
        'applies business hours that say %s outside them',
        async (outside) => {
            const businessHours = { days: { mon: [['09:00', '17:00']] }, outside }
            const runId = await govern({ businessHours })
            const closed = refused({
                status: 423,
                code: 'run.freeze_active',
                title: 'Outside business hours',
                detail: `This approval was not recorded. Approve the run again if the business hours of the environment open before its approval deadline at ${deadline()}, or reject it to release its lock.`,
                freezeReason: null,
                freezeEndsAt: null
            })
            expect(await judge(runId, monday('09:00:00'))).toMatchObject({ status: 'queued' })
            expect(await judge(runId, monday('17:00:00'))).toMatchObject(
                outside === 'require_approval' ? { status: 'queued' } : closed
            )
        }
    )

    it('reads business hours in the time zone of the project', async () => {
        const businessHours = { days: { mon: [['09:00', '17:00']] } }
        const runId = await govern({ businessHours }, { project: { timezone: 'Asia/Bangkok' } })
        expect(await judge(runId, monday('09:00:00'))).toMatchObject({ status: 'queued' })
        expect(await judge(runId, monday('10:00:00'))).toMatchObject(refused({ status: 423 }))
    })

    it('judges the calendar after eligibility, before step-up and only while nothing moves', async () => {
        const runId = await govern({ freezeDates: [holiday] }, { protect: true })
        const stale = person('admin', { at: since(400_000) })
        const during = monday('09:30:00')
        const freeze = frozen('Holiday', '2026-01-05T10:00:00.000Z')
        expect(await judge(runId, during, stale)).toMatchObject(freeze)
        expect(await judge(runId, monday('10:00:00'), stale)).toMatchObject(
            refused({ code: 'auth.step_up_required' })
        )
        expect(await judge(runId, during, requester)).toMatchObject(
            refused({ code: 'approval.self_approval' })
        )
        expect(await judge(runId, during, stale, 'rejected')).toMatchObject(
            refused({ code: 'auth.step_up_required' })
        )
        const getRunApprovalDecision = moveRun
        expect(await judge(runId, during, approver, 'approved', { getRunApprovalDecision })).toEqual({
            kind: 'moved'
        })
        // The release is looked at before the calendar.
        await releaseIs('building')
        expect(await judge(runId, during)).toMatchObject(refused({ code: 'run.unavailable' }))
    })

    it('queues nothing by a calendar it cannot read', async () => {
        const runId = await govern({ freeze: [weekly] })
        // No recurring window can be evaluated before the year 1.
        app = build({ databaseTime: async () => new Date('0000-06-01T00:00:00Z') })
        expect(await send(approver, runId)).toMatchObject({
            http: 409,
            code: 'run.policy_unavailable',
            detail: expect.stringContaining('check the calendar of the environment')
        })
        expect(votes()).toEqual([])
    })

    it.each([
        ['nothing else changed', false, 200],
        ['a freeze has begun since', true, 423]
    ])('judges again when the window closed before the write and %s', async (_case, freeze, http) => {
        const runId = freeze ? await govern({ freezeDates: [freezeNow()] }) : await waiting()
        const jobIds: string[] = []
        const written: string[] = []
        app = build({
            databaseTime: vi.fn(store.databaseTime).mockResolvedValueOnce(since(90_000)),
            completeRunApproval: async (org, input) => {
                jobIds.push(input.dispatchJobId)
                const result = await store.completeRunApproval(org, input)
                written.push(result)
                return result
            }
        })
        expect(await send(approver, runId)).toMatchObject({ http })
        // The evaluated windows reach the store as they are: a minute ending before a write costs one more.
        expect(written[0]).toBe('stale')
        expect(written.filter((result) => result === 'recorded')).toHaveLength(freeze ? 0 : 1)
        expect(new Set(jobIds).size).toBe(written.length)
        expect(jobs().map(({ id }) => id)).toEqual(freeze ? [] : [jobIds.at(-1)])
    })

    it('records nothing for a rerun no longer allowed, and lets that run be rejected', async () => {
        await publish({ action: { rerun: 'never_after_success', lock: { scope: 'none' } } })
        const [first, second] = [await waiting(), await waiting()]
        expect(await send(approver, first)).toMatchObject({ run: { status: 'queued' } })
        exec("UPDATE run SET status = 'succeeded' WHERE id = ?", first)
        expect(await send(approver, second)).toMatchObject({
            http: 409,
            code: 'run.rerun_not_allowed',
            detail: expect.stringMatching(/was not recorded.*Reject the run to release its lock/)
        })
        expect([await statusOf(second), votes().length, jobs().length]).toEqual(['awaiting_approval', 1, 1])
        expect(await reject(approver, second)).toMatchObject({ run: { status: 'rejected' } })
    })

    it.each(['approve', 'reject'])('says the clocks differ, not to sign in again, on %s', async (verb) => {
        const runId = await waiting()
        // Signed in a minute ahead of the database's clock.
        const voter = person('admin', { at: since(-60_000) })
        const body = verb === 'reject' ? { comment: 'No' } : {}
        const response = await post(app, voter, `/${runId}/${verb}`, body)
        expect(response.headers.get('retry-after')).toBe('5')
        expect(await answer(response)).toMatchObject({ http: 503, code: 'auth.clock_skew' })
        expect([await statusOf(runId), votes().length]).toEqual(['awaiting_approval', 0])
    })

    it('counts approvals and rejections against one limit', async () => {
        const runId = await waiting()
        const decide = (i: number) =>
            post(app, approver, `/${runId}/${i % 2 ? 'approve' : 'reject'}`, 'not json')
        expect((await asIfSent(29, () => decide(0))).status).toBe(422)
        expect((await decide(1)).status).toBe(422)
        for (let i = 0; i < 2; i++) expect((await decide(i)).status).toBe(429)
    })

    it('types each ready judgement for its own write alone', () => {
        // Checked by the type check, not run.
        const write = (judged: Extract<RunDecisionEvaluation, { kind: 'ready' }>, to: RunDecisionStore) => {
            if (judged.status === 'queued')
                // @ts-expect-error A queued judgement has no count for a vote short of the quorum.
                return to.commitRunApproval(scope, { ...judged.evidence, approvals: judged.approvals })
            return to.completeRunApproval(scope, {
                ...judged.evidence,
                // @ts-expect-error A waiting one has nothing to queue the run with.
                ...judged.completion,
                dispatchJobId: ''
            })
        }
        expect(write).toBeTypeOf('function')
    })
})
