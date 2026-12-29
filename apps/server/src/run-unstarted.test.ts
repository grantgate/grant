// SPDX-License-Identifier: Apache-2.0
// What the list and a run's page say of each way a run stands with no start time, each written by the code
// that writes it in production: the routes, dispatch, the dispatch job's refusal, the reconciler and a sweep.

import { createRunTokens } from '@grantgate/auth'
import {
    appendRunEventByCallback,
    authenticateRunToken,
    type DispatchTarget,
    dispatchRun,
    type ReconcileTarget,
    reconcileRun
} from '@grantgate/core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    answer,
    appFor,
    approver,
    BASE,
    clock,
    exec,
    ids,
    post,
    projectId,
    publish,
    requester,
    setUp,
    start,
    store,
    tearDown
} from './run-decision.fixtures.ts'
import { endRefusedRun } from './run-dispatch-refusal.ts'

let app: ReturnType<typeof appFor>

beforeEach(async () => {
    await setUp()
    const log = { error: () => {} }
    app = appFor(
        { runReads: { store, clock, ids, log }, runDecisions: { store, clock, ids, log } },
        { runs: {} as never }
    )
    // Runs that hold nothing back, so that each ending has its own run: `ship` waits to be approved.
    const free = { lock: { scope: 'none' }, rerun: 'always' }
    const now = {
        ...free,
        id: 'now',
        label: 'Now',
        availability: { releaseTypes: ['web'], environments: ['staging'] },
        executor: { kind: 'manual.checklist' }
    }
    await publish({ action: free, actions: [now] })
})

afterEach(tearDown)

async function started(body: object = {}) {
    const answered = await answer(start(requester, body))
    expect(answered.http).toBe(201)
    return answered.run?.id as string
}
const waiting = () => started()
const queued = () => started({ actionId: 'now' })

/** A person ends a run, over the route the dashboard uses. */
async function decide(user: string, runId: string, what: 'reject' | 'cancel', body: object = {}) {
    const response = await post(app, user, `/${runId}/${what}`, body)
    expect({ status: response.status, body: await response.json() }).toMatchObject({ status: 200 })
}

const databaseClock = (ahead = 0) => ({
    now: async () => new Date((await store.databaseTime()).getTime() + ahead)
})

type Send = (token: string, runId: string) => ReturnType<DispatchTarget['dispatch']>

/** A queued run that the dispatch engine sent this long ago to a target that answers as `dispatch` does. */
async function sent(dispatch: Send, ago = 0) {
    const runId = await queued()
    const ports = { runs: store, tokens: createRunTokens(), clock: databaseClock(-ago) }
    const target = { dispatch: (token: string) => dispatch(token, runId) }
    await dispatchRun(ports, { runId, target, attempt: 1, maxAttempts: 1 })
    return runId
}

/** A workflow that was given the run's token notes its progress. */
async function reports(runId: string, token: string) {
    const ports = {
        results: store,
        tokens: createRunTokens(),
        clock: databaseClock(),
        resultMode: async () => 'callback' as const,
        onResultIssue: () => {}
    }
    const checked = await authenticateRunToken(ports, runId, token)
    if (!checked.ok) throw new Error(checked.detail)
    expect(await appendRunEventByCallback(ports, checked.run, { note: 'Deploying.' })).toMatchObject({
        ok: true
    })
}

/** As a connector fails: whether the request left, and what the provider answered. */
const failing =
    (sentToProvider: 'no' | 'yes' | 'unknown', providerStatus?: number, code = 'unavailable') =>
    async () => {
        const options = { retryable: false, sentToProvider, providerStatus }
        throw { code, message: 'The provider did not take it.', options }
    }

/** The reconciler's look at the run, this long after now. */
const reconciled = (runId: string, ahead: number, target: ReconcileTarget = {}) =>
    reconcileRun(
        { runs: store, clock: databaseClock(ahead) },
        { runId, target, resultMode: 'provider_status' }
    )

const MINUTE = 60_000

/** The run's status, and what the list says of its start; its own page says the same. */
async function told(runId: string) {
    const read = async (path: string) => {
        const headers = { cookie: `__Host-grant_session=${approver}` }
        const response = await app.request(`${BASE}/api/v1${path}`, { headers })
        // biome-ignore lint/suspicious/noExplicitAny: read loosely, the tests say which fields they expect.
        return (await response.json()) as any
    }
    const { items } = await read(`/runs?projectId=${projectId}&limit=200`)
    const listed = items.find(({ id }: { id: string }) => id === runId)
    const { run } = await read(`/runs/${runId}`)
    expect(run.unstarted).toBe(listed.unstarted)
    return [listed.status, listed.unstarted]
}

describe('what a run with no start time says of itself', () => {
    it('has not run yet while it waits or is queued', async () => {
        expect(await told(await waiting())).toEqual(['awaiting_approval', 'not_yet'])
        expect(await told(await queued())).toEqual(['queued', 'not_yet'])
    })

    it('never ran where a person or the deadline ended it before it was sent', async () => {
        const rejected = await waiting()
        await decide(approver, rejected, 'reject', { comment: 'Not today.' })
        expect(await told(rejected)).toEqual(['rejected', 'never'])

        const dropped = await waiting()
        await decide(requester, dropped, 'cancel')
        expect(await told(dropped)).toEqual(['cancelled', 'never'])

        const unsent = await queued()
        await decide(requester, unsent, 'cancel')
        expect(await told(unsent)).toEqual(['cancelled', 'never'])

        const late = await waiting()
        const past = await databaseClock(-1000).now()
        exec('UPDATE run SET expires_at = ? WHERE id = ?', past.toISOString(), late)
        expect(await store.expireDueApprovals(null, 10)).toHaveLength(1)
        expect(await told(late)).toEqual(['expired', 'never'])
    })

    it('never ran where it was refused before the provider, or by it', async () => {
        const refused = await queued()
        const version = (await store.getRunDetail(refused))?.version as number
        const refusal = { runId: refused, expectedVersion: version, message: 'It is another build now.' }
        expect(await endRefusedRun({ store }, { ...refusal, code: 'dispatch_release_changed' })).toBe('ended')
        expect(await told(refused)).toEqual(['dispatch_failed', 'never'])

        for (const dispatch of [
            failing('no'),
            failing('yes', 422),
            // Out of attempts while the provider still asks to be left alone.
            failing('yes', 429, 'rate_limited')
        ]) {
            expect(await told(await sent(dispatch))).toEqual(['dispatch_failed', 'never'])
        }
    })

    it('is not known where the answer to its send was lost, however it ends', async () => {
        // Long enough ago that Grant is surely not sending it still, so a person may cancel it.
        const lost = await sent(failing('unknown', 502), 2 * MINUTE)
        expect(await told(lost)).toEqual(['queued', 'not_known'])

        await decide(requester, lost, 'cancel', { confirmMayStillBeRunning: true })
        expect(await told(lost)).toEqual(['cancelled', 'not_known'])

        const unfound = await sent(failing('unknown'))
        await reconciled(unfound, 5 * MINUTE, { correlate: async () => undefined })
        expect(await told(unfound)).toEqual(['dispatch_failed', 'not_known'])

        const silent = await sent(async () => ({ needsCorrelation: true }))
        await reconciled(silent, 180 * MINUTE)
        expect(await told(silent)).toEqual(['timed_out', 'not_known'])
    })

    it('is not known where the answer does not only say no, and the run stays open', async () => {
        for (const status of [408, 409, 425]) {
            expect(await told(await sent(failing('yes', status)))).toEqual(['queued', 'not_known'])
        }
    })

    it('is not known where a report came back, though the send was refused', async () => {
        const refusal = failing('yes', 422)
        const early = await sent(async (token, runId) => {
            await reports(runId, token)
            return refusal()
        })
        expect(await told(early)).toEqual(['dispatch_failed', 'not_known'])

        let kept = ''
        const late = await sent(async (token) => {
            kept = token
            return refusal()
        })
        expect(await told(late)).toEqual(['dispatch_failed', 'never'])
        await reports(late, kept)
        expect(await told(late)).toEqual(['dispatch_failed', 'not_known'])
    })

    it('says nothing of a run that has a start time', async () => {
        const running = await sent(async () => ({ externalRef: { id: '41' } }))
        expect(await told(running)).toEqual(['running', null])

        const done = await sent(async () => ({ externalRef: { id: '42' }, completed: 'succeeded' }))
        expect(await told(done)).toEqual(['succeeded', null])
    })
})
