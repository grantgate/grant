// SPDX-License-Identifier: Apache-2.0
import { untold } from '@grantgate/words/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    CORRELATION_WINDOW_MS,
    DEFAULT_RUN_TIMEOUT_MS,
    type DispatchTarget,
    dispatchRun,
    reconcileUncertainDispatch,
    spentDispatchAttempts,
    TOKEN_GRACE_MS
} from './dispatch.ts'
import { fakeTokens, fixedClock, type MemoryRuns, memoryRuns, storeClock } from './runs.fixtures.ts'

const failure = (
    code: string,
    sentToProvider: 'no' | 'yes' | 'unknown',
    extra: Record<string, unknown> = {}
) =>
    Object.assign(new Error(`${code} happened`), {
        code,
        options: { retryable: code !== 'not_found', sentToProvider, ...extra }
    })

let clock: ReturnType<typeof fixedClock>
let runs: MemoryRuns
let tokens: ReturnType<typeof fakeTokens>
let ports: Parameters<typeof dispatchRun>[0]

beforeEach(() => {
    clock = fixedClock()
    runs = memoryRuns(clock)
    tokens = fakeTokens()
    ports = { runs, tokens, clock: storeClock(clock) }
    runs.add({ id: 'r1', status: 'queued' })
})

const target = (
    dispatch: DispatchTarget['dispatch'],
    correlate?: DispatchTarget['correlate']
): DispatchTarget => ({
    dispatch: vi.fn(dispatch),
    ...(correlate && { correlate: vi.fn(correlate) })
})
const run = () => runs.runs.get('r1')

// Whatever is kept with an id says no more in another language than its English.
afterEach(() => {
    const ofEvents = runs.events.map(({ payload }) => (payload?.error ?? payload) as Record<string, unknown>)
    const ofRuns = [...runs.runs.values()].map(({ result }) => result?.error)
    for (const said of [...ofEvents, ...ofRuns]) if (said?.words) expect(untold(said as never)).toEqual([])
})

describe('dispatchRun', () => {
    it.each([
        ['what a lookup needs', { lookup: { config: { workflow: 'deploy.yml' } } }],
        ['nothing more without one', {}]
    ])('keeps %s on the event of its claim', async (_case, extra) => {
        const accepted = target(async () => ({ externalRef: { id: '1' } }))

        await dispatchRun(ports, { runId: 'r1', target: { ...accepted, ...extra }, attempt: 1 })

        expect(runs.events.find(({ type }) => type === 'dispatch_attempt')?.payload).toEqual({
            attempt: 1,
            ...extra
        })
    })

    it('stores the token hash before dispatching, then moves the run to running', async () => {
        const start = clock.now().getTime()
        const accepted = target(async (token) => {
            // The workflow may call back before the dispatch response arrives.
            expect(await tokens.verify(token, run()?.callbackTokenHash ?? '')).toBe(true)
            clock.advance(800)
            return { externalRef: { id: '9001', url: 'https://ci/9001' }, state: { repo: 'acme/app' } }
        })

        expect(await dispatchRun(ports, { runId: 'r1', target: accepted, attempt: 1 })).toEqual({
            kind: 'running'
        })
        expect(run()).toMatchObject({
            status: 'running',
            externalRef: { id: '9001', url: 'https://ci/9001' },
            executorState: { repo: 'acme/app' },
            startedAt: new Date(start + 800),
            nextReconcileAt: new Date(start + 800 + 30_000),
            timeoutAt: new Date(start + DEFAULT_RUN_TIMEOUT_MS),
            callbackTokenExpiresAt: new Date(start + DEFAULT_RUN_TIMEOUT_MS + TOKEN_GRACE_MS),
            dispatchUncertain: false
        })
        expect(runs.events.map((e) => [e.type, e.toStatus])).toEqual([
            ['dispatch_attempt', undefined],
            ['status_changed', 'running']
        ])
        expect(JSON.stringify(runs.events)).not.toContain(tokens.issued[0])
    })

    it('dispatches once when the same job runs twice at the same time', async () => {
        let release: () => void = () => undefined
        const slow = target(async () => {
            await new Promise<void>((resolve) => {
                release = resolve
            })
            return { externalRef: { id: '9001' } }
        })

        const first = dispatchRun(ports, { runId: 'r1', target: slow, attempt: 1 })
        const second = await dispatchRun(ports, { runId: 'r1', target: slow, attempt: 1 })

        expect(second).toEqual({ kind: 'skipped', status: 'uncertain' })
        release()
        expect(await first).toEqual({ kind: 'running' })
        expect(slow.dispatch).toHaveBeenCalledTimes(1)
        // The token the workflow received is still the one Grant checks.
        expect(await tokens.verify(tokens.issued[0] ?? '', run()?.callbackTokenHash ?? '')).toBe(true)
    })

    it('loses the claim to a writer that changed the run after it was read', async () => {
        runs.beforeTransition = () => {
            runs.beforeTransition = undefined
            Object.assign(runs.runs.get('r1') ?? {}, { version: 99 })
        }
        const never = target(async () => ({ externalRef: { id: '1' } }))

        expect(await dispatchRun(ports, { runId: 'r1', target: never, attempt: 1 })).toMatchObject({
            kind: 'skipped'
        })
        expect(never.dispatch).not.toHaveBeenCalled()
    })

    it('leaves a dispatch whose worker died to the reconciler, never to a second dispatch', async () => {
        let sent: () => void = () => undefined
        const requestLeft = new Promise<void>((resolve) => {
            sent = resolve
        })
        const hung = target(() => {
            sent()
            return new Promise(() => undefined)
        })

        void dispatchRun(ports, { runId: 'r1', target: hung, attempt: 1 })
        await requestLeft

        expect(run()).toMatchObject({
            status: 'queued',
            dispatchUncertain: true,
            executorState: { dispatchedAt: '2026-12-07T08:00:00.000Z' },
            nextReconcileAt: new Date(clock.now().getTime() + 60_000)
        })

        // The job's lease expires and another worker picks it up.
        clock.advance(61_000)
        const retried = target(async () => ({ externalRef: { id: 'second' } }))

        expect(await dispatchRun(ports, { runId: 'r1', target: retried, attempt: 2 })).toEqual({
            kind: 'skipped',
            status: 'uncertain'
        })
        expect(retried.dispatch).not.toHaveBeenCalled()

        const found = target(
            async () => ({}),
            async () => ({ id: '9001' })
        )

        expect(await reconcileUncertainDispatch(ports, { runId: 'r1', target: found })).toEqual({
            kind: 'running'
        })
    })

    it('releases the claim when the request certainly never left', async () => {
        await dispatchRun(ports, {
            runId: 'r1',
            target: target(async () => {
                throw failure('unavailable', 'no')
            }),
            attempt: 1
        })

        expect(tokens.issued).toHaveLength(1)
        expect(run()).toMatchObject({
            status: 'queued',
            dispatchUncertain: false,
            callbackTokenHash: null,
            callbackTokenExpiresAt: null,
            timeoutAt: null,
            nextReconcileAt: null
        })
    })

    it.each([
        ['that may be tried again', failure('cancelled', 'no')],
        ['that otherwise would not be', failure('not_found', 'no')]
    ])('gives back a claim Grant stopped, %s, on the last attempt too', async (_case, error) => {
        const stopped = target(async () => {
            throw error
        })

        expect(
            await dispatchRun(ports, { runId: 'r1', target: stopped, attempt: 4, stopping: () => true })
        ).toMatchObject({ kind: 'retry' })

        expect(run()).toMatchObject({ status: 'queued', dispatchUncertain: false, callbackTokenHash: null })
        expect(runs.events.at(-1)?.payload).toEqual({ retry: true, code: error.code, stopped: true })
        expect(spentDispatchAttempts(runs.events)).toBe(0)
    })

    it.each([
        ['ends the run on the last attempt when Grant was not stopping', 'no', false, 'dispatch_failed'],
        ['never sends again what the provider refused while Grant stopped', 'yes', true, 'dispatch_failed'],
        ['leaves to the reconciler what may have left while Grant stopped', 'unknown', true, 'uncertain']
    ] as const)('%s', async (_case, sentToProvider, stops, kind) => {
        const failing = target(async () => {
            throw failure(
                'cancelled',
                sentToProvider,
                sentToProvider === 'yes' ? { providerStatus: 422 } : {}
            )
        })
        // A first attempt for the provider's refusal, which no limit would end by itself.
        const attempt = sentToProvider === 'yes' ? 1 : 4

        expect(
            await dispatchRun(ports, { runId: 'r1', target: failing, attempt, stopping: () => stops })
        ).toEqual({ kind })
        expect(spentDispatchAttempts(runs.events)).toBe(1)
    })

    it('finishes fire-and-forget and synchronous executors at once', async () => {
        await dispatchRun(ports, {
            runId: 'r1',
            target: target(async () => ({ externalRef: { id: '1' } })),
            attempt: 1,
            fireAndForget: true
        })
        expect(run()?.status).toBe('succeeded')

        runs.add({ id: 'r2', status: 'queued' })
        await dispatchRun(ports, {
            runId: 'r2',
            target: target(async () => ({ completed: 'succeeded' })),
            attempt: 1
        })
        expect(runs.runs.get('r2')?.status).toBe('succeeded')
    })

    it('retries an error that never left, with backoff, then gives up', async () => {
        const failing = target(async () => {
            throw failure('unavailable', 'no')
        })
        const outcomes = []

        for (let attempt = 1; attempt <= 4; attempt++) {
            const outcome = await dispatchRun(ports, { runId: 'r1', target: failing, attempt })
            outcomes.push(outcome)
            if (outcome.kind === 'retry') clock.advance(outcome.until.getTime() - clock.now().getTime())
        }

        expect(outcomes).toEqual([
            { kind: 'retry', afterMs: 16_000, until: new Date('2026-12-07T08:00:16Z') },
            { kind: 'retry', afterMs: 17_000, until: new Date('2026-12-07T08:00:33Z') },
            { kind: 'retry', afterMs: 19_000, until: new Date('2026-12-07T08:00:52Z') },
            { kind: 'dispatch_failed' }
        ])
        expect(run()).toMatchObject({
            status: 'dispatch_failed',
            finishedAt: clock.now(),
            result: { error: { code: 'unavailable', message: 'unavailable happened' } },
            callbackTokenHash: null,
            callbackTokenExpiresAt: null,
            timeoutAt: null,
            nextReconcileAt: null
        })
    })

    it('ends a definitely refused dispatch on the job’s last attempt', async () => {
        const limited = target(async () => {
            throw failure('rate_limited', 'yes', { providerStatus: 429, retryAfterMs: 20_000 })
        })

        expect(
            await dispatchRun(ports, { runId: 'r1', target: limited, attempt: 2, maxAttempts: 2 })
        ).toEqual({
            kind: 'dispatch_failed'
        })
        expect(run()).toMatchObject({ status: 'dispatch_failed', dispatchUncertain: false })
    })

    it('revokes the credential of a failure that was never sent, whatever status it carries', async () => {
        // A connector that was refused its own sign-in keeps the status, and says nothing was dispatched.
        const refused = target(async () => {
            throw failure('auth_failed', 'no', { providerStatus: 401 })
        })
        expect(
            await dispatchRun(ports, { runId: 'r1', target: refused, attempt: 1, maxAttempts: 1 })
        ).toEqual({ kind: 'dispatch_failed' })
        expect(run()).toMatchObject({
            status: 'dispatch_failed',
            result: { error: { providerStatus: 401 } },
            callbackTokenHash: null,
            callbackTokenExpiresAt: null,
            timeoutAt: null,
            nextReconcileAt: null
        })
    })

    it('keeps the credential of a dispatch the provider itself refused', async () => {
        const rejected = target(async () => {
            throw failure('invalid_request', 'yes', { providerStatus: 422, retryable: false })
        })
        await dispatchRun(ports, { runId: 'r1', target: rejected, attempt: 1 })
        expect(run()).toMatchObject({
            status: 'dispatch_failed',
            callbackTokenHash: `hash(${tokens.issued[0]})`
        })
    })

    it('waits as long as the provider asks after a rate limit', async () => {
        runs.add({
            id: 'r1',
            status: 'queued',
            executorState: { repo: 'acme/app', correlationError: { code: 'stale' } }
        })
        const limited = target(async () => {
            throw failure('rate_limited', 'yes', { providerStatus: 429, retryAfterMs: 20_000 })
        })

        expect(await dispatchRun(ports, { runId: 'r1', target: limited, attempt: 1 })).toEqual({
            kind: 'retry',
            afterMs: 35_000,
            until: new Date(clock.now().getTime() + 35_000)
        })
        expect(run()).toMatchObject({
            status: 'queued',
            callbackTokenHash: null,
            callbackTokenExpiresAt: null,
            timeoutAt: null
        })
        const until = new Date(clock.now().getTime() + 35_000)
        expect(run()?.executorState).toEqual({ repo: 'acme/app', retryNotBeforeMs: until.getTime() })
        clock.advance(34_999)
        const early = target(async () => ({ externalRef: { id: 'early' } }))
        expect(await dispatchRun(ports, { runId: 'r1', target: early, attempt: 2 })).toEqual({
            kind: 'waiting',
            afterMs: 1,
            until
        })
        expect(early.dispatch).not.toHaveBeenCalled()
        expect(tokens.issued).toHaveLength(1)
        clock.advance(1)
        const accepted = target(async () => {
            expect(run()?.executorState).not.toHaveProperty('retryNotBeforeMs')
            return { externalRef: { id: '1' } }
        })
        expect(await dispatchRun(ports, { runId: 'r1', target: accepted, attempt: 2 })).toEqual({
            kind: 'running'
        })
        expect(tokens.issued).toHaveLength(2)
        expect(run()).toMatchObject({
            callbackTokenHash: `hash(${tokens.issued[1]})`,
            timeoutAt: new Date(clock.now().getTime() + DEFAULT_RUN_TIMEOUT_MS),
            callbackTokenExpiresAt: new Date(clock.now().getTime() + DEFAULT_RUN_TIMEOUT_MS + TOKEN_GRACE_MS)
        })
    })

    it.each([-1, 0.9, NaN, Infinity, Number.MAX_SAFE_INTEGER, 1000n, null])(
        'ends a refused dispatch instead of scheduling an invalid delay: %s',
        async (retryAfterMs) => {
            const limited = target(async () => {
                throw failure('rate_limited', 'yes', { providerStatus: 429, retryAfterMs })
            })
            expect(await dispatchRun(ports, { runId: 'r1', target: limited, attempt: 1 })).toEqual({
                kind: 'dispatch_failed'
            })
            expect(run()?.result?.error?.code).toBe('dispatch_retry_delay_invalid')
            expect(run()).toMatchObject({
                callbackTokenHash: null,
                callbackTokenExpiresAt: null,
                timeoutAt: null,
                nextReconcileAt: null
            })
        }
    )

    it.each(['9999-12-23T23:59:59.999Z', '9999-12-24T00:00:00.000Z'])(
        'keeps headroom for queue leases beyond the retry deadline: %s',
        async (deadline) => {
            const retryAfterMs = Date.parse(deadline) - clock.now().getTime() - 15_000
            const limited = target(async () => {
                throw failure('rate_limited', 'yes', { providerStatus: 429, retryAfterMs })
            })
            const result = await dispatchRun(ports, { runId: 'r1', target: limited, attempt: 1 })
            expect(result).toEqual(
                deadline.startsWith('9999-12-24')
                    ? { kind: 'dispatch_failed' }
                    : { kind: 'retry', afterMs: retryAfterMs + 15_000, until: new Date(deadline) }
            )
        }
    )

    it('does not send or defer with an invalid restored retry deadline', async () => {
        runs.add({ id: 'r1', status: 'queued', executorState: { retryNotBeforeMs: Number.MAX_SAFE_INTEGER } })
        const dispatch = target(async () => ({ externalRef: { id: '1' } }))
        expect(await dispatchRun(ports, { runId: 'r1', target: dispatch, attempt: 2 })).toEqual({
            kind: 'dispatch_failed'
        })
        expect(run()?.result?.error?.code).toBe('dispatch_retry_deadline_invalid')
        expect(dispatch.dispatch).not.toHaveBeenCalled()
        expect(tokens.issued).toEqual([])
    })

    it('ends an exhausted job even while its retry time is in the future', async () => {
        runs.add({
            id: 'r1',
            status: 'queued',
            executorState: { retryNotBeforeMs: clock.now().getTime() + 10_000 }
        })
        const dispatch = target(async () => ({ externalRef: { id: '1' } }))
        expect(
            await dispatchRun(ports, { runId: 'r1', target: dispatch, attempt: 2, maxAttempts: 1 })
        ).toEqual({ kind: 'dispatch_failed' })
        expect(dispatch.dispatch).not.toHaveBeenCalled()
        expect(tokens.issued).toEqual([])
    })

    it.each([
        { attempt: 0 },
        { attempt: 1.5 },
        { attempt: 1, maxAttempts: 0 },
        { attempt: 1, maxAttempts: 1.5 }
    ])('does not issue a token or send outside the attempt budget: %j', async (budget) => {
        const dispatch = target(async () => ({ externalRef: { id: '1' } }))
        expect(await dispatchRun(ports, { runId: 'r1', target: dispatch, ...budget })).toEqual({
            kind: 'skipped',
            status: 'invalid_attempt'
        })
        expect(dispatch.dispatch).not.toHaveBeenCalled()
        expect(tokens.issued).toEqual([])
        expect(runs.events).toEqual([])
    })

    it.each([
        { attempt: 3, maxAttempts: 2 },
        { attempt: 5, maxAttempts: 10 }
    ])('closes an exhausted queued run without a token or provider request: %j', async (budget) => {
        const dispatch = target(async () => ({ externalRef: { id: '1' } }))
        expect(await dispatchRun(ports, { runId: 'r1', target: dispatch, ...budget })).toEqual({
            kind: 'dispatch_failed'
        })
        expect(run()).toMatchObject({
            status: 'dispatch_failed',
            result: { error: { code: 'dispatch_attempt_limit' } }
        })
        expect(dispatch.dispatch).not.toHaveBeenCalled()
        expect(tokens.issued).toEqual([])
    })

    it('does not close a run claimed by another dispatch while recording exhaustion', async () => {
        runs.beforeTransition = () => {
            Object.assign(run() ?? {}, { version: 2, dispatchUncertain: true })
        }
        const dispatch = target(async () => ({ externalRef: { id: '1' } }))
        expect(await dispatchRun(ports, { runId: 'r1', target: dispatch, attempt: 5 })).toMatchObject({
            kind: 'skipped',
            status: 'uncertain'
        })
        expect(run()).toMatchObject({ status: 'queued', dispatchUncertain: true })
        expect(dispatch.dispatch).not.toHaveBeenCalled()
    })

    it('dispatches once with a current preflight and the last eligible attempt', async () => {
        const dispatch = target(async () => ({ externalRef: { id: '1' } }))
        expect(
            await dispatchRun(ports, {
                runId: 'r1',
                target: dispatch,
                attempt: 2,
                maxAttempts: 2,
                expectedVersion: 1
            })
        ).toEqual({ kind: 'running' })
        expect(dispatch.dispatch).toHaveBeenCalledTimes(1)
    })

    it('keeps the validated attempt budget while awaiting the provider', async () => {
        const dispatch = target(async () => {
            input.maxAttempts = 4
            input.attempt = 1
            throw failure('unavailable', 'no')
        })
        const input = { runId: 'r1', target: dispatch, attempt: 2, maxAttempts: 2 }
        expect(await dispatchRun(ports, input)).toEqual({ kind: 'dispatch_failed' })
    })

    it('keeps the approved dispatch target and result mode across the claim', async () => {
        const approved = target(async () => ({ externalRef: { id: '1' } }))
        const other = target(async () => ({ externalRef: { id: '2' } }))
        const input = { runId: 'r1', target: approved, attempt: 1, expectedVersion: 1, fireAndForget: false }
        runs.beforeTransition = () => {
            input.target = other
            input.fireAndForget = true
        }
        expect(await dispatchRun(ports, input)).toEqual({ kind: 'running' })
        expect(approved.dispatch).toHaveBeenCalledTimes(1)
        expect(other.dispatch).not.toHaveBeenCalled()
    })

    it('reports a stale preflight when a queued run changes during its claim', async () => {
        runs.beforeTransition = () => {
            Object.assign(run() ?? {}, { version: 2 })
        }
        const dispatch = target(async () => ({ externalRef: { id: '1' } }))
        expect(
            await dispatchRun(ports, { runId: 'r1', target: dispatch, attempt: 1, expectedVersion: 1 })
        ).toEqual({
            kind: 'skipped',
            status: 'changed'
        })
        expect(dispatch.dispatch).not.toHaveBeenCalled()
        expect(runs.events).toEqual([])
    })

    it('does not use a preflight based on an older run version', async () => {
        const dispatch = target(async () => ({ externalRef: { id: '1' } }))
        expect(
            await dispatchRun(ports, { runId: 'r1', target: dispatch, attempt: 1, expectedVersion: 0 })
        ).toEqual({
            kind: 'skipped',
            status: 'changed'
        })
        expect(dispatch.dispatch).not.toHaveBeenCalled()
        expect(tokens.issued).toEqual([])
        expect(runs.events).toEqual([])
    })

    it('fails at once when the provider refused, and keeps its explanation', async () => {
        const refused = target(async () => {
            throw failure('not_found', 'yes', { hint: 'Check the workflow file.', providerStatus: 404 })
        })

        expect(await dispatchRun(ports, { runId: 'r1', target: refused, attempt: 1 })).toEqual({
            kind: 'dispatch_failed'
        })
        expect(run()?.result).toEqual({
            error: {
                code: 'not_found',
                message: 'not_found happened',
                hint: 'Check the workflow file.',
                providerStatus: 404
            }
        })
    })

    it.each([
        ['a 5xx or timeout', failure('timeout', 'unknown')],
        ['an unclassified error', new TypeError('socket hang up')]
    ])('never dispatches again after %s, and hands the run to the reconciler', async (_, error) => {
        const uncertain = target(async () => {
            throw error
        })

        expect(await dispatchRun(ports, { runId: 'r1', target: uncertain, attempt: 1 })).toEqual({
            kind: 'uncertain'
        })
        expect(run()).toMatchObject({
            status: 'queued',
            dispatchUncertain: true,
            executorState: { dispatchedAt: '2026-12-07T08:00:00.000Z' },
            nextReconcileAt: new Date(clock.now().getTime() + 15_000)
        })

        // A retried job must not dispatch a second time.
        expect(await dispatchRun(ports, { runId: 'r1', target: uncertain, attempt: 2 })).toEqual({
            kind: 'skipped',
            status: 'uncertain'
        })
        expect(uncertain.dispatch).toHaveBeenCalledTimes(1)
    })

    it('correlates when the provider accepted without saying which run it started', async () => {
        const accepted = target(async () => ({ needsCorrelation: true, state: { repo: 'acme/app' } }))

        expect(await dispatchRun(ports, { runId: 'r1', target: accepted, attempt: 1 })).toEqual({
            kind: 'uncertain'
        })
        expect(run()?.executorState).toEqual({
            repo: 'acme/app',
            dispatchedAt: '2026-12-07T08:00:00.000Z',
            dispatchAccepted: true
        })
    })

    it('does not dispatch a run that left queued', async () => {
        runs.setStatus('r1', 'cancelled')
        const never = target(async () => ({ externalRef: { id: '1' } }))

        expect(await dispatchRun(ports, { runId: 'r1', target: never, attempt: 1 })).toEqual({
            kind: 'skipped',
            status: 'cancelled'
        })
        expect(never.dispatch).not.toHaveBeenCalled()
        expect(await dispatchRun(ports, { runId: 'nope', target: never, attempt: 1 })).toEqual({
            kind: 'skipped',
            status: 'missing'
        })
    })

    it('keeps a result that arrived while the dispatch was in flight', async () => {
        const raced = target(async () => {
            // The workflow finished and called back before the dispatch response.
            runs.setStatus('r1', 'succeeded')
            return { externalRef: { id: '1', url: 'https://ci/1' }, state: { repo: 'acme/app' } }
        })

        expect(await dispatchRun(ports, { runId: 'r1', target: raced, attempt: 1 })).toEqual({
            kind: 'skipped',
            status: 'succeeded'
        })
        // The status stays as reported, and the provider's run is still recorded.
        expect(run()).toMatchObject({
            status: 'succeeded',
            externalRef: { id: '1', url: 'https://ci/1' },
            executorState: { repo: 'acme/app' }
        })
        expect(runs.events.at(-1)).toMatchObject({
            type: 'dispatch_result',
            payload: { externalRef: '1', afterResult: true }
        })
    })

    it('keeps the links of a report that started the run before the dispatch answered', async () => {
        const reported = [{ label: 'Workflow', url: 'https://ci/1/report' }]
        const links = [{ label: 'Build', url: 'https://ci/1' }]
        const raced = target(async () => {
            const claimed = run()
            if (!claimed?.callbackTokenExpiresAt) throw new Error('the run was not claimed')
            claimed.guardedCallbackDeadline = claimed.callbackTokenExpiresAt
            expect(
                await runs.commitCallbackStart({
                    runId: 'r1',
                    orgId: claimed.orgId,
                    projectId: claimed.projectId,
                    releaseId: claimed.releaseId,
                    version: claimed.version,
                    hash: claimed.callbackTokenHash ?? '',
                    expiresAt: claimed.callbackTokenExpiresAt,
                    startedAt: clock.now(),
                    links: reported
                })
            ).toBe(true)
            return { externalRef: { id: '1' }, state: { links } }
        })

        expect(await dispatchRun(ports, { runId: 'r1', target: raced, attempt: 1 })).toEqual({
            kind: 'skipped',
            status: 'running'
        })
        expect(run()).toMatchObject({
            status: 'running',
            externalRef: { id: '1' },
            executorState: { links, reportedLinks: reported }
        })
        // It has not ended, so the provider's answer is not one that came after a result.
        expect(runs.events.at(-1)?.payload).toEqual({ externalRef: '1' })
    })

    it.each([307, 304])('reports an unexpected dispatch status %s when no run is found', async (status) => {
        const redirected = target(
            async () => {
                throw failure('unknown', 'unknown', { providerStatus: status })
            },
            async () => undefined
        )
        expect(await dispatchRun(ports, { runId: 'r1', target: redirected, attempt: 1 })).toEqual({
            kind: 'uncertain'
        })
        clock.advance(CORRELATION_WINDOW_MS)
        expect(await reconcileUncertainDispatch(ports, { runId: 'r1', target: redirected })).toEqual({
            kind: 'dispatch_failed'
        })
        expect(run()?.result?.error).toMatchObject({
            code: 'correlation_timeout',
            message: expect.stringContaining(`HTTP ${status}`),
            hint: expect.stringContaining('API URL')
        })
        // What is not known is said once, by the diagnostic, and Grant is who searched.
        const answer = status === 307 ? 'redirected the dispatch' : 'sent an unexpected dispatch response'
        expect(run()?.result?.error?.message).toBe(
            `The provider ${answer} (HTTP ${status}); Grant could not confirm whether it started a run. ` +
                'Grant searched for the run and found none.'
        )
        expect(run()?.result?.error?.words).toMatchObject({
            message: [
                {
                    id: status === 307 ? 'failure.diagnostic_redirected' : 'failure.diagnostic_unexpected',
                    params: { status }
                },
                { id: 'failure.searched_none' }
            ],
            hint: [{ id: 'failure.check_url_search' }]
        })
    })

    it.each([408, 409, 425, 418])(
        'keeps a run a %s answered open, with what was said of it, until a search finds none',
        async (status) => {
            const answered = target(
                async () => {
                    throw failure('conflict', 'unknown', {
                        providerStatus: status,
                        hint: 'Look there first.'
                    })
                },
                async () => undefined
            )

            expect(await dispatchRun(ports, { runId: 'r1', target: answered, attempt: 1 })).toEqual({
                kind: 'uncertain'
            })

            expect(run()).toMatchObject({ status: 'queued', dispatchUncertain: true })
            expect(runs.events.find(({ type }) => type === 'error')?.payload).toEqual({
                during: 'dispatch',
                code: 'conflict',
                message: 'conflict happened',
                // The connector's hint may be about a refusal, so it gives way.
                hint: 'Check at the provider whether anything started before you run the action again. If nothing started, cancel this run.',
                hintLooksFirst: true,
                providerStatus: status,
                words: { id: 'failure.look_before_another' }
            })

            clock.advance(CORRELATION_WINDOW_MS)
            expect(await reconcileUncertainDispatch(ports, { runId: 'r1', target: answered })).toEqual({
                kind: 'dispatch_failed'
            })
            expect(run()?.result?.error).toMatchObject({
                code: 'correlation_timeout',
                message:
                    `The provider answered the dispatch with an error that does not rule out a run (HTTP ${status}); ` +
                    'Grant could not confirm whether it started a run. Grant searched for the run and found none.',
                // The address answered: it is not what to check.
                hint: expect.not.stringContaining('API URL')
            })
        }
    )

    it.each([302, 408, 409, 425, 500, undefined])(
        'takes no connector’s word that a send was refused, with status %s',
        async (providerStatus) => {
            const sure = target(async () => {
                throw failure('invalid_request', 'yes', { providerStatus })
            })

            expect(await dispatchRun(ports, { runId: 'r1', target: sure, attempt: 1 })).toEqual({
                kind: 'uncertain'
            })

            expect(run()).toMatchObject({ status: 'queued', dispatchUncertain: true })
            expect(run()?.callbackTokenHash).not.toBeNull()
        }
    )

    it('keeps a connector’s hint that looks first, which knows where', async () => {
        const answered = target(async () => {
            throw failure('conflict', 'unknown', {
                providerStatus: 409,
                hint: 'Look under Actions first.',
                hintLooksFirst: true
            })
        })

        await dispatchRun(ports, { runId: 'r1', target: answered, attempt: 1 })

        expect(runs.events.find(({ type }) => type === 'error')?.payload).toMatchObject({
            hint: 'Look under Actions first. If nothing started, cancel this run.',
            words: { hint: [{ english: 'Look under Actions first.' }, { id: 'failure.cancel_if_not' }] }
        })
    })

    it.each([
        ['a plain refusal', 422],
        ['a server’s error', 502],
        ['nothing at all', undefined]
    ])(
        'keeps what was said of a send answered by %s whose outcome is unknown',
        async (_case, providerStatus) => {
            const status = providerStatus === undefined ? {} : { providerStatus }
            const lost = target(async () => {
                throw failure('unavailable', 'unknown', { ...status, hint: 'Try it again.' })
            })

            await dispatchRun(ports, { runId: 'r1', target: lost, attempt: 1 })

            expect(runs.events.filter(({ type }) => type === 'error').map(({ payload }) => payload)).toEqual([
                {
                    during: 'dispatch',
                    code: 'unavailable',
                    message: 'unavailable happened',
                    hint: 'Check at the provider whether anything started before you run the action again. If nothing started, cancel this run.',
                    hintLooksFirst: true,
                    words: { id: 'failure.look_before_another' },
                    ...status
                }
            ])
            expect(run()?.executorState).not.toHaveProperty('unexpectedStatus')
        }
    )

    it('keeps a connector’s name for its message beside Grant’s advice, unless the text is cut', async () => {
        const words = { message: [{ id: 'failure.not_answered' }], hint: [{ id: 'provider.unknown' }] }
        const said = async (runId: string, hint: string) => {
            runs.add({ id: runId, status: 'queued' })
            const lost = target(async () => {
                throw failure('unavailable', 'unknown', { hint, words })
            })
            await dispatchRun(ports, { runId, target: lost, attempt: 1 })

            return runs.events.findLast(({ type }) => type === 'error')?.payload
        }

        expect(await said('r2', 'Try it again.')).toMatchObject({
            words: { message: words.message, hint: [{ id: 'failure.look_before_another' }] }
        })
        expect(await said('r3', 'x'.repeat(5000))).toMatchObject({
            words: { id: 'failure.look_before_another' }
        })
    })

    // Some sentences arise only on a send like this, where Grant's advice takes the hint's place.
    it.each([
        ['a message alone', 'failure.not_answered', {}],
        ['a message and a hint that does not look first', 'failure.settings_unread', { hint: 'Try again.' }]
    ])('keeps the one id of %s beside Grant’s advice', async (_case, id, extra) => {
        const lost = target(async () => {
            throw failure('unavailable', 'unknown', { ...extra, words: { id } })
        })

        await dispatchRun(ports, { runId: 'r1', target: lost, attempt: 1 })

        expect(runs.events.find(({ type }) => type === 'error')?.payload).toMatchObject({
            message: 'unavailable happened',
            hint: 'Check at the provider whether anything started before you run the action again. If nothing started, cancel this run.',
            words: { message: [{ id }], hint: [{ id: 'failure.look_before_another' }] }
        })
    })

    it.each([
        ['looks first nowhere', { hint: 'Try it again.' }],
        ['is absent', {}]
    ])('keeps the id of Grant’s withheld sentence when the hint beside it %s', async (_case, extra) => {
        const words = { id: 'failure.withheld_message' }
        const withheld = target(async () => {
            throw failure('unavailable', 'unknown', { ...extra, words })
        })

        await dispatchRun(ports, { runId: 'r1', target: withheld, attempt: 1 })

        expect(runs.events.find(({ type }) => type === 'error')?.payload).toMatchObject({
            message: 'unavailable happened',
            hint: expect.stringContaining('If nothing started, cancel this run.'),
            words: { message: [words], hint: [{ id: 'failure.look_before_another' }] }
        })
    })

    it('says to look first after a failure no connector classified, with none of its text', async () => {
        const thrown = target(async () => {
            throw new TypeError('token=abc123')
        })

        await dispatchRun(ports, { runId: 'r1', target: thrown, attempt: 1 })

        expect(runs.events.filter(({ type }) => type === 'error').map(({ payload }) => payload)).toEqual([
            {
                during: 'dispatch',
                code: 'error',
                message: 'Sending the run met an unexpected error.',
                errorName: 'TypeError',
                hint: 'Check at the provider whether anything started before you run the action again. If nothing started, cancel this run.',
                hintLooksFirst: true,
                words: { id: 'failure.send_unexpected' }
            }
        ])
        expect(JSON.stringify(runs.events)).not.toContain('abc123')
    })

    it('says nothing of a send the provider accepted without naming the run', async () => {
        const accepted = target(async () => ({}))

        expect(await dispatchRun(ports, { runId: 'r1', target: accepted, attempt: 1 })).toEqual({
            kind: 'uncertain'
        })

        expect(runs.events.filter(({ type }) => type === 'error')).toEqual([])
    })

    it('does not replace a reference the run already has', async () => {
        const raced = target(async () => {
            runs.setStatus('r1', 'cancelled')
            Object.assign(runs.runs.get('r1') ?? {}, { externalRef: { id: 'first' } })
            return { externalRef: { id: 'second' } }
        })

        await dispatchRun(ports, { runId: 'r1', target: raced, attempt: 1 })
        expect(run()?.externalRef).toEqual({ id: 'first' })
    })
})

describe('a claim bound to what was judged', () => {
    const evidence = {
        orgId: 'org',
        projectId: 'project',
        releaseId: 'release',
        releaseRevision: 1,
        releaseRowVersion: 3,
        actionId: 'ship',
        environmentId: null,
        publishedRevisionId: 'revision',
        rerun: 'after_failure' as const,
        connection: null
    }
    const sent = () => target(async () => ({ externalRef: { id: '9001' } }))
    const around = (from: number, until: number) => ({
        from: clock.now().getTime() + from,
        until: clock.now().getTime() + until
    })
    const untouched = () => {
        expect(run()).toMatchObject({ status: 'queued', version: 1, callbackTokenHash: null })
        expect(runs.events).toEqual([])
    }

    it('sends from the first instant of the judged window', async () => {
        const input = { runId: 'r1', attempt: 1, timeWindow: around(0, 1) }

        expect(await dispatchRun(ports, { ...input, target: sent() })).toEqual({ kind: 'running' })
    })

    it.each([
        ['the window has ended', -1, 0],
        ['the window has not begun', 1, 2]
    ])('sends nothing when %s, and asks for a new judgement', async (_case, from, until) => {
        const never = sent()

        expect(
            await dispatchRun(ports, {
                runId: 'r1',
                target: never,
                attempt: 1,
                timeWindow: around(from, until)
            })
        ).toEqual({ kind: 'rejudge' })
        expect(never.dispatch).not.toHaveBeenCalled()
        untouched()
    })

    it('binds the claim to the evidence, and asks for a new judgement when it no longer holds', async () => {
        const judged: unknown[] = []
        runs.evidenceHolds = (given) => {
            judged.push(given)
            return false
        }
        const never = sent()

        expect(await dispatchRun(ports, { runId: 'r1', target: never, attempt: 1, evidence })).toEqual({
            kind: 'rejudge'
        })
        expect(judged).toEqual([evidence])
        expect(never.dispatch).not.toHaveBeenCalled()
        untouched()
    })

    it('says where the run went, not to judge again, when it left queued before the claim', async () => {
        runs.beforeTransition = () => {
            runs.beforeTransition = undefined
            Object.assign(runs.runs.get('r1') ?? {}, { status: 'cancelled', version: 2 })
        }
        const never = sent()

        expect(
            await dispatchRun(ports, {
                runId: 'r1',
                target: never,
                attempt: 1,
                expectedVersion: 1,
                timeWindow: around(-1, 1),
                evidence
            })
        ).toEqual({ kind: 'skipped', status: 'cancelled' })
        expect(never.dispatch).not.toHaveBeenCalled()
    })

    it('leaves the window and the evidence out of the writes after the claim', async () => {
        const bound: boolean[] = []
        runs.beforeTransition = (transition) => {
            bound.push(transition.timeWindow !== undefined || transition.evidence !== undefined)
        }
        const accepted = target(async () => {
            // Both the window and the evidence end while the provider answers.
            clock.advance(1000)
            runs.evidenceHolds = () => false
            return { externalRef: { id: '9001' } }
        })

        expect(
            await dispatchRun(ports, {
                runId: 'r1',
                target: accepted,
                attempt: 1,
                timeWindow: around(0, 1),
                evidence
            })
        ).toEqual({ kind: 'running' })
        expect(bound).toEqual([true, false])
    })
})

describe('dispatch on the database clock', () => {
    const unread = 'database clock unavailable'
    const accepts = async () => ({ externalRef: { id: '1' } })
    const silent = async () => ({ needsCorrelation: true })
    const rejects = (error: Error) => async () => {
        throw error
    }

    afterEach(() => {
        vi.useRealTimers()
    })

    it.each([-5, 5])('records database times when the app server’s clock is %s hours off', async (hours) => {
        const start = clock.now().getTime()
        vi.setSystemTime(start + hours * 3600_000)
        const slow = target(async () => {
            clock.advance(800)
            return { externalRef: { id: '1' } }
        })

        await dispatchRun(ports, { runId: 'r1', target: slow, attempt: 1, fireAndForget: true })

        const answered = new Date(start + 800)
        expect(run()).toMatchObject({
            callbackTokenExpiresAt: new Date(start + DEFAULT_RUN_TIMEOUT_MS + TOKEN_GRACE_MS),
            timeoutAt: new Date(start + DEFAULT_RUN_TIMEOUT_MS),
            startedAt: answered,
            finishedAt: answered,
            updatedAt: answered
        })
        expect(runs.events.map((event) => event.at)).toEqual([new Date(start), answered])
    })

    it.each([
        [
            'a retry',
            failure('unavailable', 'no'),
            { executorState: { retryNotBeforeMs: Date.parse('2026-12-07T08:00:21Z') } }
        ],
        ['a lookup', failure('timeout', 'unknown'), { nextReconcileAt: new Date('2026-12-07T08:00:20Z') }]
    ])('times %s from a sample taken after the request, not before it', async (_case, error, expected) => {
        const slow = target(async () => {
            clock.advance(5_000)
            throw error
        })

        await dispatchRun(ports, { runId: 'r1', target: slow, attempt: 1 })
        expect(run()).toMatchObject(expected)
    })

    const noDate = { now: async () => new Date(Number.NaN) }
    const claimed = new Date('2026-12-07T08:00:00Z')
    const later = (ms: number) => new Date(claimed.getTime() + ms)

    it.each([
        ['the claim', 1, () => storeClock(clock, 1), unread],
        ['closing an exhausted job', 5, () => storeClock(clock, 1), unread],
        ['the claim, on a sample that is no date', 1, () => noDate, 'no usable time']
    ])('sends and changes nothing when the clock fails before %s', async (_case, attempt, broken, why) => {
        const before = { ...run() }
        const unsent = target(accepts)
        const failing = { ...ports, clock: broken() }

        await expect(dispatchRun(failing, { runId: 'r1', target: unsent, attempt })).rejects.toThrow(why)
        expect(run()).toEqual(before)
        expect(runs.events).toEqual([])
        expect(tokens.issued).toEqual([])
        expect(unsent.dispatch).not.toHaveBeenCalled()
    })

    it.each([
        ['an exhausted job', 5, {}],
        ['an invalid retry deadline', 2, { executorState: { retryNotBeforeMs: 'soon' } }]
    ])('closes %s with the one time it read', async (_case, attempt, stored) => {
        Object.assign(run() ?? {}, stored)
        const database = storeClock(clock, 2)
        const input = { runId: 'r1', target: target(accepts), attempt }

        expect(await dispatchRun({ ...ports, clock: database }, input)).toEqual({ kind: 'dispatch_failed' })
        expect(database.reads).toBe(1)
        expect(run()).toMatchObject({ finishedAt: claimed, updatedAt: claimed })
    })

    it.each([
        [
            'an accepted run',
            accepts,
            'running',
            {
                status: 'running',
                externalRef: { id: '1' },
                startedAt: claimed,
                nextReconcileAt: later(30_000)
            }
        ],
        [
            'a completed run',
            async () => ({ completed: 'succeeded' as const }),
            'succeeded',
            { status: 'succeeded', finishedAt: claimed }
        ],
        [
            'an acceptance that names no run',
            silent,
            'uncertain',
            { status: 'queued', dispatchUncertain: true, nextReconcileAt: later(15_000) }
        ],
        [
            'a request that never left',
            rejects(failure('unavailable', 'no')),
            'retry',
            {
                dispatchUncertain: false,
                executorState: { retryNotBeforeMs: later(16_000).getTime() }
            }
        ],
        [
            'an uncertain request',
            rejects(failure('timeout', 'unknown')),
            'uncertain',
            { dispatchUncertain: true, nextReconcileAt: later(15_000) }
        ],
        [
            'a refusal, naming the provider’s error',
            rejects(failure('not_found', 'yes', { providerStatus: 404 })),
            'dispatch_failed',
            { status: 'dispatch_failed', finishedAt: claimed, result: { error: { code: 'not_found' } } }
        ]
    ])('records %s at the claim’s time when the clock then fails', async (_case, answer, kind, stored) => {
        const sent = target(async () => {
            clock.advance(5_000)
            return answer()
        })
        const database = storeClock(clock, 2)
        const input = { runId: 'r1', target: sent, attempt: 1 }

        expect(await dispatchRun({ ...ports, clock: database }, input)).toMatchObject({ kind })
        expect(database.reads).toBe(2)
        expect(run()).toMatchObject({ ...stored, updatedAt: claimed })
        expect(runs.events.map((event) => event.at)).toEqual(runs.events.map(() => claimed))
        await dispatchRun(ports, { ...input, attempt: 2 })
        expect(sent.dispatch).toHaveBeenCalledTimes(1)
    })

    it('takes a sample that is no date after the answer like a failed read', async () => {
        let reads = 0
        const database = { now: async () => (++reads === 1 ? clock.now() : new Date(Number.NaN)) }
        const input = { runId: 'r1', target: target(accepts), attempt: 1 }

        expect(await dispatchRun({ ...ports, clock: database }, input)).toEqual({ kind: 'running' })
        expect(run()).toMatchObject({ startedAt: claimed, updatedAt: claimed })
    })

    it.each([
        ['an accepted run', accepts],
        ['a request that never left', rejects(failure('unavailable', 'no'))]
    ])('stays claimed when the clock and then the write of %s both fail', async (_case, answer) => {
        let writes = 0
        runs.beforeTransition = () => {
            if (++writes === 2) throw new Error('database unreachable')
        }
        const sent = target(answer)
        const failing = { ...ports, clock: storeClock(clock, 2) }

        await expect(dispatchRun(failing, { runId: 'r1', target: sent, attempt: 1 })).rejects.toThrow(
            'database unreachable'
        )
        expect(run()).toMatchObject({ status: 'queued', dispatchUncertain: true })
        expect(await dispatchRun(ports, { runId: 'r1', target: sent, attempt: 2 })).toEqual({
            kind: 'skipped',
            status: 'uncertain'
        })
        expect(sent.dispatch).toHaveBeenCalledTimes(1)
    })

    it('keeps where a run went when the clock fails after its result already arrived', async () => {
        const raced = target(async () => {
            runs.setStatus('r1', 'succeeded')
            clock.advance(5_000)
            return { externalRef: { id: '1' } }
        })
        const failing = { ...ports, clock: storeClock(clock, 2) }

        expect(await dispatchRun(failing, { runId: 'r1', target: raced, attempt: 1 })).toEqual({
            kind: 'skipped',
            status: 'succeeded'
        })
        expect(run()).toMatchObject({ status: 'succeeded', externalRef: { id: '1' }, updatedAt: claimed })
    })
})

describe('reconcileUncertainDispatch', () => {
    beforeEach(async () => {
        await dispatchRun(ports, {
            runId: 'r1',
            target: target(async () => {
                throw failure('timeout', 'unknown')
            }),
            attempt: 1
        })
    })

    it.each([
        ['fails', () => storeClock(clock, 1), 'database clock unavailable'],
        ['gives no date', () => ({ now: async () => new Date(Number.NaN) }), 'no usable time']
    ])('changes nothing when the clock %s before the lookup', async (_case, broken, why) => {
        const lookup = target(
            async () => ({}),
            async () => ({ id: '9001' })
        )
        const before = { ...run() }
        const events = runs.events.length
        const failing = { ...ports, clock: broken() }

        await expect(reconcileUncertainDispatch(failing, { runId: 'r1', target: lookup })).rejects.toThrow(
            why
        )
        expect(lookup.correlate).not.toHaveBeenCalled()
        expect(run()).toEqual(before)
        expect(runs.events).toHaveLength(events)
    })

    it.each([
        ['the run it found', 0, { id: '9001' }, { kind: 'running' }, { externalRef: { id: '9001' } }],
        ['giving up', CORRELATION_WINDOW_MS, undefined, { kind: 'dispatch_failed' }, {}],
        [
            'another lookup',
            0,
            undefined,
            { kind: 'pending', afterMs: 15_000, nextAt: new Date('2026-12-07T08:00:15Z') },
            { nextReconcileAt: new Date('2026-12-07T08:00:15Z') }
        ]
    ])(
        'records %s at the time it started when the clock then fails',
        async (_case, wait, found, outcome, stored) => {
            clock.advance(wait)
            const started = clock.now()
            const lookup = target(
                async () => ({}),
                async () => {
                    clock.advance(5_000)
                    return found
                }
            )
            const failing = { ...ports, clock: storeClock(clock, 2) }

            expect(await reconcileUncertainDispatch(failing, { runId: 'r1', target: lookup })).toEqual(
                outcome
            )
            expect(run()).toMatchObject({ ...stored, updatedAt: started })
            expect(runs.events.at(-1)?.at.getTime()).toBeLessThanOrEqual(started.getTime())
        }
    )

    it('moves the run to running when correlation finds it', async () => {
        const since: Date[] = []
        const found = target(
            async () => ({}),
            async (from) => {
                since.push(from)
                return { id: '9001', url: 'https://ci/9001' }
            }
        )

        clock.advance(15_000)
        expect(await reconcileUncertainDispatch(ports, { runId: 'r1', target: found })).toEqual({
            kind: 'running'
        })
        expect(since).toEqual([new Date('2026-12-07T08:00:00Z')])
        expect(run()).toMatchObject({
            status: 'running',
            startedAt: new Date('2026-12-07T08:00:00Z'),
            dispatchUncertain: false,
            externalRef: { id: '9001', url: 'https://ci/9001' }
        })
        expect(found.dispatch).not.toHaveBeenCalled()
    })

    it('keeps looking inside the window, even while the provider is down', async () => {
        const missing = target(
            async () => ({}),
            async () => undefined
        )
        const down = target(
            async () => ({}),
            async () => {
                throw failure('unavailable', 'no')
            }
        )

        clock.advance(15_000)
        expect(await reconcileUncertainDispatch(ports, { runId: 'r1', target: missing })).toMatchObject({
            kind: 'pending'
        })
        clock.advance(15_000)
        expect(await reconcileUncertainDispatch(ports, { runId: 'r1', target: down })).toMatchObject({
            kind: 'pending'
        })
        expect(run()).toMatchObject({
            status: 'queued',
            nextReconcileAt: new Date(clock.now().getTime() + 15_000)
        })
    })

    it('schedules another lookup from the time the last lookup finished', async () => {
        const missing = target(
            async () => ({}),
            async () => {
                clock.advance(10_000)
                return undefined
            }
        )
        clock.advance(15_000)
        const outcome = await reconcileUncertainDispatch(ports, { runId: 'r1', target: missing })
        const nextAt = new Date(clock.now().getTime() + 15_000)
        expect(outcome).toEqual({ kind: 'pending', afterMs: 15_000, nextAt })
        expect(run()?.nextReconcileAt).toEqual(nextAt)
    })

    it('fails the run when nothing turns up within two minutes', async () => {
        const missing = target(
            async () => ({}),
            async () => undefined
        )

        clock.advance(CORRELATION_WINDOW_MS)
        expect(await reconcileUncertainDispatch(ports, { runId: 'r1', target: missing })).toEqual({
            kind: 'dispatch_failed'
        })
        expect(run()?.result?.error).toMatchObject({
            code: 'correlation_timeout',
            hint: expect.stringContaining('run-name')
        })
        expect(missing.dispatch).not.toHaveBeenCalled()
    })

    it('records why correlation failed and reports that cause, not a missing marker', async () => {
        const forbidden = target(
            async () => ({}),
            async () => {
                throw failure('permission_denied', 'yes', { hint: 'Give the App Actions: read.' })
            }
        )

        clock.advance(15_000)
        await reconcileUncertainDispatch(ports, { runId: 'r1', target: forbidden })
        expect(runs.events.at(-1)).toMatchObject({
            type: 'error',
            payload: {
                during: 'correlation',
                code: 'permission_denied',
                message: 'permission_denied happened'
            }
        })
        expect(run()?.executorState).toMatchObject({ correlationError: { code: 'permission_denied' } })

        // Found on the next pass: the old error no longer describes the run.
        clock.advance(15_000)
        await reconcileUncertainDispatch(ports, {
            runId: 'r1',
            target: target(
                async () => ({}),
                async () => ({ id: '9001' })
            )
        })
        expect(run()?.status).toBe('running')
        expect(run()?.executorState).toEqual({ dispatchedAt: '2026-12-07T08:00:00.000Z' })
    })

    const failing = (error: Error) =>
        target(
            async () => ({}),
            async () => {
                throw error
            }
        )
    const nothing = () =>
        target(
            async () => ({}),
            async () => undefined
        )
    /** What was said of the searches; the send has a word of its own. */
    const errors = () =>
        runs.events.filter(
            ({ type, payload }) =>
                type === 'error' && (payload as { during: string }).during === 'correlation'
        )
    const look = (lookup: DispatchTarget) =>
        reconcileUncertainDispatch(ports, { runId: 'r1', target: lookup })
    const held = { status: 'queued', dispatchUncertain: true, result: null }

    it.each([
        ['the provider is down', failure('unavailable', 'no')],
        ['the credential is refused', failure('permission_denied', 'yes')],
        ['something unexpected is thrown', new TypeError('socket hang up')]
    ])('never takes a search that failed for one that found nothing: %s', async (_case, error) => {
        clock.advance(CORRELATION_WINDOW_MS)
        const waits: number[] = []

        for (let pass = 0; pass < 10; pass++) {
            const outcome = await look(failing(error))
            waits.push(outcome.kind === 'pending' ? outcome.afterMs : 0)
            clock.advance(waits[pass] as number)
        }

        // Further and further apart, up to five minutes.
        expect(waits).toEqual([30_000, 60_000, 120_000, ...Array(7).fill(300_000)])
        expect(run()).toMatchObject(held)
        // Once for the reason, not for each pass that met it.
        expect(errors()).toHaveLength(1)
        expect(JSON.stringify([run(), runs.events])).not.toContain('socket hang up')

        // A search that does look, and finds nothing, settles it.
        expect(await look(nothing())).toEqual({ kind: 'dispatch_failed' })
        expect(run()?.result?.error).toMatchObject({ code: 'correlation_timeout' })
    })

    it('never ends a run whose dispatch the provider accepted because a search finds none', async () => {
        runs.add({ id: 'r2', status: 'queued' })
        await dispatchRun(ports, {
            runId: 'r2',
            target: target(async () => ({ needsCorrelation: true, state: { repo: 'acme/app' } })),
            attempt: 1
        })
        const lookAgain = (lookup: DispatchTarget) =>
            reconcileUncertainDispatch(ports, { runId: 'r2', target: lookup })
        clock.advance(CORRELATION_WINDOW_MS)

        // A failed search writes the run's state anew: what says it was accepted must outlast that.
        await lookAgain(failing(failure('unavailable', 'no')))

        for (let pass = 0; pass < 3; pass++) {
            clock.advance(300_000)
            expect(await lookAgain(nothing())).toMatchObject({ kind: 'pending' })
        }

        expect(runs.runs.get('r2')).toMatchObject({
            ...held,
            executorState: { repo: 'acme/app', dispatchAccepted: true }
        })

        // The run may still turn up.
        const found = target(
            async () => ({}),
            async () => ({ id: '9001' })
        )

        expect(await lookAgain(found)).toEqual({ kind: 'running' })
        expect(runs.runs.get('r2')).toMatchObject({ dispatchUncertain: false, externalRef: { id: '9001' } })
    })

    it('waits the longest at once after the window where another try would not help', async () => {
        const forbidden = failing(failure('permission_denied', 'yes', { retryable: false }))

        // Inside the window the run may yet appear, so the pace stays.
        clock.advance(15_000)
        expect(await look(forbidden)).toMatchObject({ afterMs: 15_000 })
        clock.advance(CORRELATION_WINDOW_MS)

        expect(await look(forbidden)).toMatchObject({ kind: 'pending', afterMs: 300_000 })
    })

    it('records a found fire_and_forget run as succeeded, with where it ran', async () => {
        const found = target(
            async () => ({}),
            async () => ({ id: '9001' })
        )
        clock.advance(15_000)

        expect(
            await reconcileUncertainDispatch(ports, { runId: 'r1', target: found, fireAndForget: true })
        ).toEqual({ kind: 'succeeded' })
        expect(run()).toMatchObject({
            status: 'succeeded',
            dispatchUncertain: false,
            externalRef: { id: '9001' },
            // When it was sent, not when the search found it.
            startedAt: new Date('2026-12-07T08:00:00Z'),
            finishedAt: clock.now(),
            nextReconcileAt: null
        })
    })

    it('keeps no credential a lookup error quotes', async () => {
        const token = `grant_run_${'a1B2'.repeat(8)}`
        const quoting = Object.assign(failure('permission_denied', 'yes', { hint: `sent ${token}` }), {
            message: `refused ${token}`
        })

        await look(failing(quoting))

        expect(JSON.stringify([run()?.executorState, runs.events])).not.toContain(token)
        expect(run()?.executorState).toMatchObject({
            correlationError: { message: 'refused [REDACTED:grant-token]' }
        })
    })

    it('records each new reason a search fails for, and forgets it once a search succeeds', async () => {
        clock.advance(15_000)
        await look(failing(failure('unavailable', 'no')))
        await look(failing(failure('permission_denied', 'yes')))
        expect(errors()).toHaveLength(2)

        await look(nothing())

        expect(run()?.executorState).not.toHaveProperty('correlationError')
        expect(errors()).toHaveLength(2)
    })

    it.each([
        ['with nothing to search', () => target(async () => ({})), CORRELATION_WINDOW_MS],
        ['whose search keeps failing', () => failing(failure('unavailable', 'no')), 2 * 60 * 60_000 - 1_000]
    ])('looks at a run %s no later than its time limit', async (_case, lookup, waited) => {
        const limit = run()?.timeoutAt as Date
        clock.advance(waited)

        expect(await look(lookup())).toEqual({
            kind: 'pending',
            afterMs: limit.getTime() - clock.now().getTime(),
            nextAt: limit
        })
        expect(run()).toMatchObject({ ...held, nextReconcileAt: limit })
    })

    it('says nothing new of a run nothing can search for, however long it waits', async () => {
        const events = runs.events.length
        clock.advance(10 * CORRELATION_WINDOW_MS)

        await look(target(async () => ({})))

        expect(runs.events).toHaveLength(events)
        expect(run()).toMatchObject(held)
    })

    it('records the class of an unexpected lookup error on a pass inside the window', async () => {
        clock.advance(15_000)
        await reconcileUncertainDispatch(ports, {
            runId: 'r1',
            target: target(
                async () => ({}),
                async () => {
                    throw new RangeError('bound-secret')
                }
            )
        })

        expect(runs.events.at(-1)).toMatchObject({
            type: 'error',
            payload: { during: 'correlation', code: 'error', errorName: 'RangeError' }
        })
        expect(JSON.stringify([run(), runs.events])).not.toContain('bound-secret')
    })

    it.each(['expired', 'lookup_error'] as const)(
        'discards %s from an older dispatch without changing the new claim',
        async (result) => {
            clock.advance(result === 'expired' ? CORRELATION_WINDOW_MS : 15_000)
            const previous = run()
            if (!previous) throw new Error('test run not found')
            const nextAt = new Date(clock.now().getTime() + 60_000)
            const newer = {
                version: previous.version + 2,
                callbackTokenHash: 'another-attempt',
                executorState: { dispatchedAt: clock.now().toISOString() },
                nextReconcileAt: nextAt
            }
            const events = runs.events.length
            const lookup = target(
                async () => ({}),
                async () => {
                    Object.assign(previous, newer)
                    if (result === 'lookup_error') throw failure('unavailable', 'no')
                }
            )
            expect(await reconcileUncertainDispatch(ports, { runId: 'r1', target: lookup })).toEqual({
                kind: 'skipped',
                status: 'changed'
            })
            expect(run()).toMatchObject({
                ...newer,
                status: 'queued',
                dispatchUncertain: true,
                externalRef: null
            })
            expect(runs.events).toHaveLength(events)
        }
    )

    it('keeps what was written during the lookup that found the run, and records it on the next', async () => {
        const acceptedLate = { dispatchedAt: clock.now().toISOString(), repo: 'acme/app' }
        let first = true
        const found = target(
            async () => ({}),
            async () => {
                const stored = runs.runs.get('r1')

                // The record of the acceptance landing late, with the connector's own state.
                if (first && stored)
                    Object.assign(stored, { version: stored.version + 1, executorState: acceptedLate })
                first = false

                return { id: '9001' }
            }
        )

        expect(await look(found)).toEqual({ kind: 'skipped', status: 'changed' })
        expect(run()).toMatchObject({ ...held, externalRef: null, executorState: acceptedLate })

        expect(await look(found)).toEqual({ kind: 'running' })
        expect(run()).toMatchObject({ externalRef: { id: '9001' }, executorState: acceptedLate })
    })

    it.each([
        ['finds it', async () => ({ id: '9001' }), { id: '9001' }],
        ['finds none', async () => undefined, null],
        [
            'fails',
            async () => {
                throw failure('unavailable', 'no')
            },
            null
        ]
    ])('leaves cancelled a run cancelled by hand while a search that %s', async (_case, say, ref) => {
        clock.advance(CORRELATION_WINDOW_MS)
        const cancelled = target(
            async () => ({}),
            async () => {
                const stored = runs.runs.get('r1')

                // As a person's cancellation writes it.
                if (stored) Object.assign(stored, { dispatchUncertain: false, nextReconcileAt: null })
                runs.setStatus('r1', 'cancelled')

                return say()
            }
        )

        expect(await look(cancelled)).toEqual({ kind: 'skipped', status: expect.any(String) })
        // Where it may be running is still worth keeping; nothing else of the search is.
        expect(run()).toMatchObject({
            status: 'cancelled',
            dispatchUncertain: false,
            nextReconcileAt: null,
            result: null,
            externalRef: ref
        })
    })

    it('records the run it found even when a callback finished the run during the lookup', async () => {
        const found = target(
            async () => ({}),
            async () => {
                runs.setStatus('r1', 'failed')
                return { id: '9001', url: 'https://ci/9001' }
            }
        )

        expect(await reconcileUncertainDispatch(ports, { runId: 'r1', target: found })).toEqual({
            kind: 'skipped',
            status: 'changed'
        })
        expect(run()).toMatchObject({ status: 'failed', externalRef: { id: '9001', url: 'https://ci/9001' } })
    })

    it('leaves alone a run that already finished by callback', async () => {
        runs.setStatus('r1', 'succeeded')

        expect(
            await reconcileUncertainDispatch(ports, {
                runId: 'r1',
                target: target(
                    async () => ({}),
                    async () => ({ id: '1' })
                )
            })
        ).toEqual({ kind: 'skipped', status: 'succeeded' })
    })
})

describe('a claim whose write is not answered', () => {
    const accepted = () => target(async () => ({ externalRef: { id: '1' } }))
    const released = { status: 'queued', dispatchUncertain: false, callbackTokenHash: null, timeoutAt: null }
    const claimedOnly = { status: 'queued', dispatchUncertain: true }

    /** The first write throws, once written when `written`; `read` is what the store then reads. */
    function unanswered(written: boolean, read: MemoryRuns['getRunDetail'] = (id) => runs.getRunDetail(id)) {
        let first = true
        let failed = false
        ports.runs = {
            ...runs,
            getRunDetail: (id) => (failed ? read(id) : runs.getRunDetail(id)),
            transition: async (change) => {
                if (!first) return runs.transition(change)
                first = false
                if (written) await runs.transition(change)
                failed = true
                throw new Error('connection lost')
            }
        }
    }
    const dispatch = (attempt = 1, stopping?: () => boolean) => {
        const sent = accepted()
        const outcome = dispatchRun(ports, { runId: 'r1', target: sent, attempt, stopping })
        return { sent, outcome }
    }

    it('is given back where it was written, with nothing sent', async () => {
        unanswered(true)

        const { sent, outcome } = dispatch()

        expect(await outcome).toMatchObject({ kind: 'retry' })
        expect(sent.dispatch).not.toHaveBeenCalled()
        expect(run()).toMatchObject(released)
        expect(runs.events.map(({ type, payload }) => [type, payload])).toEqual([
            ['dispatch_attempt', { attempt: 1 }],
            ['dispatch_result', { retry: true, code: 'dispatch_claim_unconfirmed' }]
        ])
    })

    it('passes the error on where it was not written', async () => {
        unanswered(false)

        const { sent, outcome } = dispatch()

        await expect(outcome).rejects.toThrow('connection lost')
        expect(sent.dispatch).not.toHaveBeenCalled()
        expect(run()).toMatchObject({ status: 'queued', dispatchUncertain: false, version: 1 })
    })

    it('passes the error on and leaves the claim where the run is claimed with another token', async () => {
        const other = 'b'.repeat(64)
        let first = true
        ports.runs = {
            ...runs,
            transition: async (change) => {
                if (!first) return runs.transition(change)
                first = false
                // Another delivery's claim lands, and this one's write does not.
                await runs.transition({ ...change, patch: { ...change.patch, callbackTokenHash: other } })
                throw new Error('connection lost')
            }
        }

        const { sent, outcome } = dispatch()

        await expect(outcome).rejects.toThrow('connection lost')
        expect(sent.dispatch).not.toHaveBeenCalled()
        expect(run()).toMatchObject({ ...claimedOnly, callbackTokenHash: other, version: 2 })
        expect(runs.events.map(({ type }) => type)).toEqual(['dispatch_attempt'])
    })

    it('leaves the claim where the run cannot be read back', async () => {
        unanswered(true, async () => {
            throw new Error('database is down')
        })

        const { sent, outcome } = dispatch()

        await expect(outcome).rejects.toThrow('database is down')
        expect(sent.dispatch).not.toHaveBeenCalled()
        expect(run()).toMatchObject(claimedOnly)
    })

    it.each([
        ['gives it back', 1, 'changed'],
        ['ends the run', 4, 'uncertain']
    ])('never %s over what was written after it was read back', async (_case, attempt, status) => {
        unanswered(true, async (id) => {
            const found = await runs.getRunDetail(id)
            const read = found && { ...found }
            const current = run()
            if (current) current.version++
            return read
        })

        expect(await dispatch(attempt).outcome).toEqual({ kind: 'skipped', status })
        expect(run()).toMatchObject(claimedOnly)
    })

    it('ends the run when that was its last attempt', async () => {
        unanswered(true)

        expect(await dispatch(4).outcome).toEqual({ kind: 'dispatch_failed' })
        expect(run()).toMatchObject({
            status: 'dispatch_failed',
            callbackTokenHash: null,
            result: { error: { code: 'dispatch_claim_unconfirmed' } }
        })
    })

    it('is given back whatever the attempts while Grant is stopping', async () => {
        unanswered(true)

        expect(await dispatch(4, () => true).outcome).toMatchObject({ kind: 'retry' })
        expect(run()).toMatchObject(released)
    })
})
