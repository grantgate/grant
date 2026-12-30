// SPDX-License-Identifier: Apache-2.0
import type { ResultMode, RunStatus } from '@grantgate/config-model'
import { untold } from '@grantgate/words/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CORRELATION_WINDOW_MS, type dispatchRun, TOKEN_GRACE_MS } from './dispatch.ts'
import {
    LIMIT_RETRIES,
    type ProviderStatus,
    type ReconcileRunInput,
    type ReconcileTarget,
    reconcileRun
} from './reconcile-run.ts'
import { authenticateRunToken, finishRunByCallback } from './run-callback.ts'
import { fakeTokens, fixedClock, type MemoryRuns, memoryRuns, storeClock } from './runs.fixtures.ts'

const HOUR = 60 * 60_000
const REF = { id: '9001', url: 'https://ci.test/9001' }

let clock: ReturnType<typeof fixedClock>
let runs: MemoryRuns
let tokens: ReturnType<typeof fakeTokens>
let ports: Parameters<typeof dispatchRun>[0]

beforeEach(() => {
    clock = fixedClock()
    runs = memoryRuns(clock)
    tokens = fakeTokens()
    ports = { runs, tokens, clock: storeClock(clock) }
})

// Whatever a test here has a run told is read in the reader's language, and says no more there.
afterEach(() => {
    for (const { result } of runs.runs.values()) {
        const error = result?.error
        if (error?.words) expect(untold(error)).toEqual([])
    }
})

const at = (ms: number) => new Date(clock.now().getTime() + ms)
const run = () => {
    const found = runs.runs.get('r1')
    if (!found) throw new Error('no run')
    return found
}
const running = (more: Parameters<MemoryRuns['add']>[0] | object = {}) =>
    runs.add({
        id: 'r1',
        status: 'running',
        externalRef: REF,
        startedAt: clock.now(),
        timeoutAt: at(HOUR),
        nextReconcileAt: clock.now(),
        ...more
    })

const said = (status: ProviderStatus['status'], more: Partial<ProviderStatus> = {}): ProviderStatus => ({
    status,
    providerStatus: status === 'running' ? 'in_progress' : `completed/${status}`,
    ...more
})
const answers = (answer: () => ProviderStatus | Promise<ProviderStatus>) => ({
    status: vi.fn(async () => answer())
})
const failure = (code: string, more: object = {}) =>
    Object.assign(new Error(`${code} happened`), {
        code,
        options: { retryable: true, sentToProvider: 'yes', ...more }
    })
const fails = (error: unknown) => answers(() => Promise.reject(error))

const reconcile = (
    target: ReconcileTarget,
    resultMode: ResultMode = 'provider_status',
    more: Partial<ReconcileRunInput> = {}
) => reconcileRun(ports, { runId: 'r1', target, resultMode, ...more })

const eventTypes = () => runs.events.map((event) => event.type)
const waits = () => (run().nextReconcileAt as Date).getTime() - clock.now().getTime()

describe('a running run the provider is asked about', () => {
    it.each(['succeeded', 'failed', 'cancelled'] as const)(
        'is settled as %s, in one write',
        async (status) => {
            running()
            clock.advance(60_000)
            const target = answers(() =>
                said(status, { note: 'All done', links: [{ label: 'Logs', url: 'https://ci.test/logs' }] })
            )

            expect(await reconcile(target)).toEqual({ kind: status })

            expect(target.status).toHaveBeenCalledWith(REF, undefined)
            expect(run()).toMatchObject({
                status,
                finishedAt: clock.now(),
                nextReconcileAt: null,
                dispatchUncertain: false,
                result: {
                    conclusion: status,
                    providerStatus: `completed/${status}`,
                    note: 'All done',
                    links: [{ label: 'Logs', url: 'https://ci.test/logs' }]
                }
            })
            expect(runs.events).toMatchObject([
                {
                    type: 'status_changed',
                    fromStatus: 'running',
                    toStatus: status,
                    actor: 'system',
                    payload: {
                        providerStatus: `completed/${status}`,
                        ...(status === 'cancelled' && { cancelReason: 'provider' })
                    }
                }
            ])
        }
    )

    it.each([
        ['as it started', 0, 0],
        ['while it ran', 40_000, 40_000],
        ['just now', 60_000, 60_000],
        ['before it started', -1, 60_000],
        ['later than now', 60_001, 60_000],
        ['at no time at all', Number.NaN, 60_000]
    ])('ends at the provider’s time of finishing, unless that is %s', async (_name, after, ends) => {
        running()
        const startedAt = clock.now().getTime()
        clock.advance(60_000)

        await reconcile(answers(() => said('succeeded', { finishedAt: new Date(startedAt + after) })))

        expect(run()).toMatchObject({ finishedAt: new Date(startedAt + ends), updatedAt: clock.now() })
    })

    it('keeps only what may be stored of what the provider says', async () => {
        running()
        const token = `ghp_${'a'.repeat(36)}`
        const target = answers(() =>
            said('failed', {
                providerStatus: `bad\u0000 \uD800 ${token}`,
                note: `${'n'.repeat(5000)}`,
                links: [
                    { label: 'script', url: 'javascript:alert(1)' },
                    ...Array.from({ length: 12 }, (_, index) => ({
                        label: `${token} ${index}`,
                        url: `https://ci.test/${index}`
                    }))
                ]
            })
        )

        await reconcile(target)

        const { result } = run()
        expect(result?.providerStatus).toBe('bad\uFFFD \uFFFD [REDACTED:github-token]')
        expect(result?.note).toHaveLength(4000)
        expect(result?.links).toHaveLength(10)
        expect(JSON.stringify([run(), runs.events])).not.toContain(token)
        expect(JSON.stringify(result)).not.toContain('javascript')
    })

    it('spaces its looks out while nothing is new, and notes each change once', async () => {
        running({ timeoutAt: at(24 * HOUR) })
        let providerStatus = 'queued'
        const target = answers(() => said('running', { providerStatus }))
        const seen: number[] = []

        for (let look = 0; look < 5; look++) {
            expect(await reconcile(target)).toEqual({ kind: 'checked' })
            seen.push(waits())
        }
        expect(seen).toEqual([30_000, 60_000, 120_000, 300_000, 300_000])

        providerStatus = 'in_progress'
        await reconcile(target)
        expect(waits()).toBe(30_000)
        expect(run().executorState).toEqual({ statusCheck: { providerStatus: 'in_progress', unchanged: 0 } })
        expect(runs.events.map(({ type, payload }) => [type, payload])).toEqual([
            ['provider_update', { providerStatus: 'queued' }],
            ['provider_update', { providerStatus: 'in_progress' }]
        ])
        expect(run()).toMatchObject({ status: 'running', result: null })
    })

    it('says a page shows the run otherwise once its status is read again, with nothing new', async () => {
        running({ timeoutAt: at(24 * HOUR) })
        const written = vi.spyOn(runs, 'transition')
        const answering = answers(() => said('running', { providerStatus: 'in_progress' }))

        for (const target of [answering, fails(failure('unavailable')), answering, answering]) {
            await reconcile(target)
        }

        expect(written.mock.calls.map(([write]) => [write.events?.length, write.shown])).toEqual([
            [1, undefined],
            [1, undefined],
            [0, true],
            [0, undefined]
        ])
    })

    it('looks again at its time limit when that comes before the next look', async () => {
        running({ timeoutAt: at(10_000) })

        await reconcile(answers(() => said('pending')))

        expect(waits()).toBe(10_000)
    })

    it('takes a provider’s failure but not its success while the workflow is to report', async () => {
        running()

        expect(
            await reconcile(
                answers(() => said('succeeded')),
                'callback'
            )
        ).toEqual({ kind: 'checked' })
        expect(run()).toMatchObject({ status: 'running', result: null })

        expect(
            await reconcile(
                answers(() => said('failed')),
                'callback'
            )
        ).toEqual({ kind: 'failed' })
    })

    it.each(['manual', 'fire_and_forget'] as const)('is not asked about a %s run', async (mode) => {
        running()
        const target = answers(() => said('succeeded'))

        expect(await reconcile(target, mode)).toEqual({ kind: 'checked' })

        expect(target.status).not.toHaveBeenCalled()
        expect(run().nextReconcileAt).toEqual(run().timeoutAt)
    })

    it.each([
        ['its executor has no status', {}, {}],
        ['it has no provider reference', { externalRef: null }, answers(() => said('succeeded'))]
    ])('waits for its time limit when %s', async (_name, stored, target) => {
        running(stored)

        expect(await reconcile(target)).toEqual({ kind: 'checked' })

        expect(run().nextReconcileAt).toEqual(run().timeoutAt)
        expect(runs.events).toEqual([])
    })

    it('records a provider that cannot be asked once, and waits as long as it asks', async () => {
        running({ timeoutAt: at(24 * HOUR) })
        const refused = fails(failure('auth_failed', { hint: 'Fix the key.' }))

        await reconcile(refused)
        await reconcile(refused)
        expect(waits()).toBe(60_000)
        expect(run().executorState).toMatchObject({ statusCheck: { error: { code: 'auth_failed' } } })
        expect(runs.events.map(({ type, payload }) => [type, payload])).toEqual([
            [
                'error',
                {
                    during: 'status',
                    code: 'auth_failed',
                    message: 'auth_failed happened',
                    hint: 'Fix the key.'
                }
            ]
        ])

        await reconcile(fails(failure('rate_limited', { retryAfterMs: 900_000 })))
        expect(waits()).toBe(900_000)
        expect(eventTypes()).toEqual(['error', 'error'])
    })

    it.each([
        [900_000_000, 60 * 60_000],
        [Number.NaN, 30_000],
        [-5, 30_000],
        ['soon', 30_000]
    ])('takes a wait of %s from a provider within reason', async (retryAfterMs, waited) => {
        running({ timeoutAt: at(24 * HOUR) })

        await reconcile(fails(failure('rate_limited', { retryAfterMs })))

        expect(waits()).toBe(waited)
    })

    it('keeps nothing but the class of what is not a connector’s failure', async () => {
        running()

        await reconcile(fails(new TypeError('secret in words')))

        expect(runs.events).toMatchObject([{ type: 'error', payload: { errorName: 'TypeError' } }])
        expect(JSON.stringify([run(), runs.events])).not.toContain('secret in words')
    })
})

describe('a running run past its time limit', () => {
    // Kept by an earlier look, as where the last one cannot be made.
    it('says once what to do of a status it could not read, also from what it had kept', async () => {
        const hint = 'Look at the run in the provider, then decide.'
        running({
            timeoutAt: at(1),
            executorState: { limitRetries: LIMIT_RETRIES }
        })

        await reconcile(fails(failure('unavailable', { hint, hintLooksFirst: true })))
        clock.advance(1)
        await reconcile({})

        expect(run().result?.error?.hint).toBe(hint)
    })

    it.each([
        [
            'its provider still runs it',
            answers(() => said('running')),
            'did not finish within its time limit'
        ],
        [
            'its provider is down',
            fails(failure('unavailable')),
            'could not read its status: unavailable happened'
        ],
        ['its executor has no status', {}, 'did not finish within its time limit']
    ])('is timed out when %s', async (_name, target, message) => {
        running({ timeoutAt: clock.now(), executorState: { limitRetries: LIMIT_RETRIES } })

        expect(await reconcile(target)).toEqual({ kind: 'timed_out' })

        expect(run()).toMatchObject({
            status: 'timed_out',
            finishedAt: clock.now(),
            nextReconcileAt: null,
            result: { error: { code: 'run_timed_out', message: expect.stringContaining(message) } }
        })
        expect(runs.events).toMatchObject([
            { type: 'status_changed', fromStatus: 'running', toStatus: 'timed_out' }
        ])
    })

    it('is told that nobody marked it done, where a person was to', async () => {
        running({ timeoutAt: clock.now(), externalRef: null })

        expect(await reconcile({}, 'manual')).toEqual({ kind: 'timed_out' })

        expect(run().result?.error).toMatchObject({
            words: { id: 'failure.unmarked' },
            message: 'Nobody marked this run as done within its time limit, so Grant ended it.',
            hint: expect.stringContaining('Check whether the work was done')
        })
    })

    it('says so when the provider reports a success the workflow never reported', async () => {
        running({ timeoutAt: clock.now() })

        await reconcile(
            answers(() => said('succeeded')),
            'callback'
        )

        expect(run().result).toMatchObject({
            providerStatus: 'completed/succeeded',
            error: { message: expect.stringContaining('its result did not reach Grant') }
        })
        // The provider's own word is kept there, and not quoted in what a card says.
        expect(run().result?.error?.message).not.toContain('completed/succeeded')
    })

    it('keeps a result the provider has for it, however late it is read', async () => {
        running({ timeoutAt: at(-HOUR) })

        expect(await reconcile(answers(() => said('succeeded')))).toEqual({ kind: 'succeeded' })
    })

    it('does not end before it was last written, whatever the clock says', async () => {
        const later = at(HOUR)
        running({ timeoutAt: at(-1), updatedAt: later })

        await reconcile({})

        expect(run().finishedAt).toEqual(later)
    })

    it('still takes a result the workflow reports while its token is valid', async () => {
        const issued = await tokens.issue()
        running({
            timeoutAt: clock.now(),
            callbackTokenHash: issued.hash,
            callbackTokenExpiresAt: at(TOKEN_GRACE_MS)
        })
        await reconcile({})
        clock.advance(TOKEN_GRACE_MS - 1)
        const callbacks = {
            results: runs,
            resultMode: async () => undefined,
            tokens,
            clock: storeClock(clock),
            onResultIssue: () => undefined
        }
        const authenticated = await authenticateRunToken(callbacks, 'r1', issued.token)
        if (!authenticated.ok) throw new Error(authenticated.detail)

        const finished = await finishRunByCallback(callbacks, authenticated.run, { status: 'succeeded' })

        expect(finished).toMatchObject({ ok: true })
        expect(run()).toMatchObject({ status: 'succeeded', result: { conclusion: 'succeeded' } })

        clock.advance(1)
        expect(await authenticateRunToken(callbacks, 'r1', issued.token)).toMatchObject({ status: 401 })
    })
})

describe('a failure at the time limit', () => {
    const down = () => Promise.reject(failure('unavailable'))
    const lost = {
        status: 'queued' as const,
        dispatchUncertain: true,
        externalRef: null,
        executorState: { dispatchedAt: '2026-12-07T08:00:00.000Z' }
    }
    const kinds = [
        ['status call', {}, fails(failure('unavailable'))],
        ['search', lost, { correlate: down }]
    ] as const

    it.each(kinds)('of a %s is given two more looks, then ends the run', async (_name, stored, target) => {
        running({ timeoutAt: clock.now(), ...stored })
        const held = run().status

        for (let look = 0; look < LIMIT_RETRIES; look++) {
            expect(await reconcile(target)).toEqual({ kind: 'pending', afterMs: 30_000 })
            expect(run()).toMatchObject({ status: held, result: null })
            clock.advance(30_000)
        }

        expect(await reconcile(target)).toEqual({ kind: 'timed_out' })
        expect(run().result?.error?.message).toContain('unavailable happened')
    })

    it.each(kinds)('of a %s is not retried when it says it will last', async (_name, stored) => {
        running({ timeoutAt: clock.now(), ...stored })
        const refused = () => Promise.reject(failure('permission_denied', { retryable: false }))

        expect(await reconcile({ ...fails(failure('x', { retryable: false })), correlate: refused })).toEqual(
            {
                kind: 'timed_out'
            }
        )
    })

    it.each([
        ['status call', 600_000, 600_000, {}],
        ['status call', 60 * 60_000, 15 * 60_000, {}],
        ['search', 600_000, 600_000, lost],
        ['search', 60 * 60_000, 15 * 60_000, lost],
        ['search', 1_000, 30_000, lost]
    ])('of a %s that asks for %i ms is looked at again after %i', async (_name, asked, waited, stored) => {
        const limited = () => Promise.reject(failure('rate_limited', { retryAfterMs: asked }))
        running({ timeoutAt: clock.now(), ...stored })

        expect(await reconcile({ ...answers(limited), correlate: limited })).toEqual({
            kind: 'pending',
            afterMs: waited
        })
        expect(waits()).toBe(waited)
    })

    it.each([
        ['status call', {}],
        ['search', lost]
    ])('of a %s is written on the run while it is held, once for each reason', async (_name, stored) => {
        const failingWith = (code: string) => {
            const rejected = () => Promise.reject(failure(code))
            return { ...answers(rejected), correlate: rejected }
        }
        const errors = () => runs.events.filter(({ type }) => type === 'error')
        running({ timeoutAt: clock.now(), ...stored })

        await reconcile(failingWith('unavailable'))
        expect(errors()).toMatchObject([
            { payload: { code: 'unavailable', message: 'unavailable happened' } }
        ])
        expect(JSON.stringify(run().executorState)).toContain('unavailable happened')

        await reconcile(failingWith('unavailable'))
        expect(errors()).toHaveLength(1)

        running({ timeoutAt: clock.now(), ...stored })
        await reconcile(failingWith('unavailable'))
        await reconcile(failingWith('rate_limited'))
        expect(errors().at(-1)).toMatchObject({ payload: { code: 'rate_limited' } })
        expect(JSON.stringify(run().executorState)).toContain('rate_limited happened')
    })

    it('that passes leaves the provider’s answer to settle the run', async () => {
        running({ timeoutAt: clock.now() })
        await reconcile(fails(new TypeError('socket hang up')))
        clock.advance(30_000)

        expect(await reconcile(answers(() => said('succeeded')))).toEqual({ kind: 'succeeded' })
    })

    it('counts the looks of the search against those of the status that follows', async () => {
        running({ timeoutAt: clock.now(), ...lost })
        await reconcile({ correlate: down })

        const found = { correlate: async () => REF, ...fails(failure('unavailable')) }
        expect(await reconcile(found)).toEqual({ kind: 'pending', afterMs: 30_000 })
        expect(run()).toMatchObject({ status: 'running', externalRef: REF })
        expect(await reconcile(found)).toEqual({ kind: 'timed_out' })
    })

    it.each(kinds)('of a %s is no verdict when Grant is stopping', async (_name, stored, target) => {
        running({ timeoutAt: clock.now(), ...stored })

        const outcome = await reconcile(target, 'provider_status', { abandoned: () => true })

        expect(outcome).toEqual({ kind: 'skipped', status: 'stopped' })
        expect(run().version).toBe(1)
    })

    it.each(kinds)('of a %s writes nothing over a run written meanwhile', async (_name, stored) => {
        running({ timeoutAt: clock.now(), ...stored })
        const moved = async () => {
            Object.assign(run(), { version: 2 })
            return down()
        }

        expect(await reconcile({ ...answers(moved), correlate: moved })).toEqual({
            kind: 'skipped',
            status: 'changed'
        })
        expect(run()).toMatchObject({ version: 2, result: null })
    })
})

describe('a run that another writer moves', () => {
    const callbackWins = () => {
        const current = run()
        Object.assign(current, {
            status: 'failed',
            version: current.version + 1,
            result: { conclusion: 'failed' }
        })
    }

    it.each([
        ['it would be settled', 'succeeded', {}],
        ['it would be timed out', 'running', { timeoutAt: new Date(0) }],
        ['its next look would be recorded', 'running', {}]
    ] as const)('keeps the other result when %s', async (_name, status, stored) => {
        running(stored)
        const target = answers(() => {
            callbackWins()
            return said(status)
        })

        expect(await reconcile(target)).toEqual({ kind: 'skipped', status: 'changed' })

        expect(run()).toMatchObject({ status: 'failed', result: { conclusion: 'failed' }, version: 2 })
        expect(runs.events).toEqual([])
    })

    it.each([
        ['it would be settled', 'succeeded', {}],
        ['it would be timed out', 'running', { timeoutAt: new Date(0) }],
        ['its next look would be recorded', 'running', {}]
    ] as const)(
        'writes nothing over a run written since it was read, when %s',
        async (_name, status, stored) => {
            running(stored)
            // Still running: only the version says that this look read something older.
            const target = answers(() => {
                Object.assign(run(), { version: 2, executorState: { kept: true } })
                return said(status)
            })

            expect(await reconcile(target)).toEqual({ kind: 'skipped', status: 'changed' })

            expect(run()).toMatchObject({ status: 'running', version: 2, executorState: { kept: true } })
            expect(runs.events).toEqual([])
        }
    )

    it('is settled once when two workers look at the same time', async () => {
        running()
        let arrived = 0
        let open: () => void = () => undefined
        const both = new Promise<void>((resolve) => {
            open = resolve
        })
        const target = answers(async () => {
            if (++arrived === 2) open()
            await both
            return said('succeeded')
        })

        const outcomes = await Promise.all([reconcile(target), reconcile(target)])

        expect(outcomes).toContainEqual({ kind: 'succeeded' })
        expect(outcomes).toContainEqual({ kind: 'skipped', status: 'changed' })
        expect(eventTypes()).toEqual(['status_changed'])
    })

    it.each<RunStatus>([
        'queued',
        'awaiting_approval',
        'succeeded',
        'failed',
        'cancelled',
        'timed_out',
        'dispatch_failed'
    ])('is left alone once it is %s', async (status) => {
        running({ status, timeoutAt: new Date(0) })
        const target = answers(() => said('failed'))

        expect(await reconcile(target)).toEqual({ kind: 'skipped', status })

        expect(target.status).not.toHaveBeenCalled()
        expect(run().version).toBe(1)
    })

    it('is nothing to do once it is gone', async () => {
        expect(await reconcile({})).toEqual({ kind: 'skipped', status: 'missing' })
    })

    it('is not judged by a look that stopping Grant cut short', async () => {
        running({ timeoutAt: new Date(0) })

        const outcome = await reconcile(fails(failure('cancelled')), 'provider_status', {
            abandoned: () => true
        })

        expect(outcome).toEqual({ kind: 'skipped', status: 'stopped' })
        expect(run()).toMatchObject({ status: 'running', version: 1 })
    })

    it('is left as it was when the clock or the store cannot be read or written', async () => {
        running()
        ports.clock = { now: async () => Promise.reject(new Error('no clock')) }
        const target = answers(() => said('succeeded'))

        await expect(reconcile(target)).rejects.toThrow('no clock')
        expect(target.status).not.toHaveBeenCalled()

        ports.clock = storeClock(clock)
        runs.transition = async () => {
            throw new Error('no database')
        }
        await expect(reconcile(target)).rejects.toThrow('no database')
        expect(run()).toMatchObject({ status: 'running', version: 1 })
    })
})

describe('an uncertain dispatch', () => {
    const uncertain = (more: object = {}) =>
        runs.add({
            id: 'r1',
            status: 'queued',
            dispatchUncertain: true,
            executorState: { dispatchedAt: clock.now().toISOString() },
            timeoutAt: at(HOUR),
            nextReconcileAt: clock.now(),
            ...more
        })

    it('is found, or looked for again while the window is open', async () => {
        uncertain()

        expect(await reconcile({ correlate: async () => undefined })).toEqual({
            kind: 'pending',
            afterMs: 15_000
        })
        expect(await reconcile({ correlate: async () => REF })).toEqual({ kind: 'running' })
        expect(run()).toMatchObject({ status: 'running', externalRef: REF })
    })

    it('is over once a fire_and_forget run is found: its start was all there was to learn', async () => {
        uncertain()

        expect(await reconcile({ correlate: async () => REF }, 'fire_and_forget')).toEqual({
            kind: 'succeeded'
        })

        expect(run()).toMatchObject({ status: 'succeeded', externalRef: REF, finishedAt: clock.now() })
    })

    const nothing = { correlate: async () => undefined }
    const refused = { correlate: async () => Promise.reject(failure('auth_failed', { retryable: false })) }

    it('ends as never confirmed when a search made after the window finds nothing', async () => {
        uncertain()
        clock.advance(CORRELATION_WINDOW_MS)

        expect(await reconcile(nothing)).toEqual({ kind: 'dispatch_failed' })

        expect(run().result?.error).toMatchObject({
            code: 'correlation_timeout',
            message:
                'Grant does not know whether the provider started a run: Grant searched for one and found none.',
            hint: expect.stringContaining('Run the action again only if nothing started.'),
            words: {
                message: [{ id: 'failure.unknown_searched' }],
                hint: [{ id: 'failure.check_run_name' }]
            }
        })
    })

    const GENERIC = 'Check the provider for a run before running the action again.'
    const LOOK = 'Look at the run in the provider, then decide.'

    // Whatever its words: the error says of itself that its hint gives the advice.
    it.each<[string, string, boolean, string]>([
        ['says it looks first', LOOK, true, LOOK],
        ['does not say so', LOOK, false, `${GENERIC} ${LOOK}`]
    ])('says once what to do, when the search’s hint %s', async (_, hint, hintLooksFirst, advice) => {
        uncertain()
        clock.advance(CORRELATION_WINDOW_MS + HOUR)
        const refused = failure('auth_failed', { retryable: false, hint, hintLooksFirst })

        expect(await reconcile({ correlate: () => Promise.reject(refused) })).toEqual({ kind: 'timed_out' })

        expect(run().result?.error?.hint).toBe(advice)
    })

    it('still says what to do of an error that claims to, and gives no hint', async () => {
        uncertain()
        clock.advance(CORRELATION_WINDOW_MS + HOUR)
        const bare = failure('auth_failed', { retryable: false, hintLooksFirst: true })

        expect(await reconcile({ correlate: () => Promise.reject(bare) })).toEqual({ kind: 'timed_out' })

        expect(run().result?.error?.hint).toBe(GENERIC)
    })

    const unknown = 'does not know whether this run was started'
    const timedOut = async (target: Parameters<typeof reconcile>[0]) => {
        uncertain()
        clock.advance(CORRELATION_WINDOW_MS + HOUR)
        expect(await reconcile(target)).toEqual({ kind: 'timed_out' })

        return run().result?.error?.words
    }
    const rejects = (more: object, words?: object) => ({
        correlate: () =>
            Promise.reject(Object.assign(failure('auth_failed', { retryable: false, ...more }), words))
    })

    it('names each sentence of what it tells, around what a search said', async () => {
        expect(await timedOut(rejects({}))).toEqual({
            message: [
                { id: 'failure.unknown_expired' },
                { id: 'failure.search_failed_as' },
                { english: 'auth_failed happened' }
            ],
            hint: [{ id: 'failure.check_for_run' }]
        })
    })

    it('keeps the id of what a search said in Grant’s own words, after the words that lead into it', async () => {
        const words = { id: 'failure.cannot_look', params: { kind: 'auth_failed' } }
        const own = rejects({ hint: 'Look first.', hintLooksFirst: true }, { words })

        expect(await timedOut(own)).toEqual({
            message: [{ id: 'failure.unknown_expired' }, { id: 'failure.search_failed_as' }, words],
            hint: [words]
        })
    })

    it('quotes a connector’s hint beside Grant’s own advice', async () => {
        const hint = 'Sign in to the provider again.'

        expect(await timedOut(rejects({ hint }))).toMatchObject({
            hint: [{ id: 'failure.check_for_run' }, { english: hint }]
        })
    })

    it.each([
        ['nothing can be searched', {}, 'has no way to look for it'],
        ['every search fails', refused, 'last search for the run failed: auth_failed happened']
    ])('keeps its lock until its time limit when %s, then is timed out', async (_name, target, said) => {
        uncertain()
        clock.advance(CORRELATION_WINDOW_MS)

        expect(await reconcile(target)).toMatchObject({ kind: 'pending' })
        expect(run()).toMatchObject({ status: 'queued', dispatchUncertain: true, result: null })

        clock.advance(HOUR)
        expect(await reconcile(target)).toEqual({ kind: 'timed_out' })
        expect(run()).toMatchObject({
            status: 'timed_out',
            dispatchUncertain: false,
            result: { error: { code: 'run_timed_out', message: expect.stringContaining(unknown) } }
        })
        expect(run().result?.error?.message).toContain(said)
    })

    it('says of a dispatch the provider accepted that its run was not found, and what would help', async () => {
        uncertain({ executorState: { dispatchedAt: clock.now().toISOString(), dispatchAccepted: true } })
        clock.advance(CORRELATION_WINDOW_MS)
        expect(await reconcile(nothing)).toMatchObject({ kind: 'pending' })

        clock.advance(HOUR)
        expect(await reconcile(nothing)).toEqual({ kind: 'timed_out' })

        expect(run().result?.error).toMatchObject({
            code: 'run_timed_out',
            message: expect.stringMatching(/provider accepted this dispatch.*could not find the run/),
            hint: expect.stringContaining('run-name')
        })
    })

    it('is searched for once more at its time limit, and ends there when there is none', async () => {
        uncertain({ timeoutAt: clock.now() })
        clock.advance(CORRELATION_WINDOW_MS)
        const correlate = vi.fn(async () => undefined)

        // Never dispatch_failed here, though the window has closed.
        expect(await reconcile({ correlate })).toEqual({ kind: 'timed_out' })

        expect(correlate).toHaveBeenCalledOnce()
        expect(run()).toMatchObject({
            status: 'timed_out',
            dispatchUncertain: false,
            result: { error: { message: expect.stringContaining(unknown) } }
        })
    })

    it.each([
        ['timed out while its provider still runs it', 'running', 'provider_status', 'timed_out'],
        ['settled by what its provider says of it', 'succeeded', 'provider_status', 'succeeded'],
        ['succeeded at once under fire_and_forget', 'running', 'fire_and_forget', 'succeeded']
    ] as const)('when found at its time limit is %s', async (_name, status, mode, ends) => {
        uncertain({ timeoutAt: clock.now() })
        const target = { correlate: async () => REF, ...answers(() => said(status)) }

        expect(await reconcile(target, mode)).toEqual({ kind: ends })

        expect(run()).toMatchObject({ status: ends, externalRef: REF, dispatchUncertain: false })
    })

    it('ends a run found after it had finished at the provider’s time, not the search’s', async () => {
        const sent = clock.now().getTime()
        uncertain({ timeoutAt: at(60_000) })
        clock.advance(120_000)
        const done = said('succeeded', { finishedAt: new Date(sent + 30_000) })

        await reconcile({ correlate: async () => REF, ...answers(() => done) })

        expect(run()).toMatchObject({ startedAt: new Date(sent), finishedAt: new Date(sent + 30_000) })
    })

    it('says at the time limit what a dispatch was answered with, where that ruled nothing out', async () => {
        uncertain({
            timeoutAt: clock.now(),
            executorState: { dispatchedAt: clock.now().toISOString(), unexpectedStatus: 409 }
        })

        await reconcile({})

        expect(run().result?.error).toMatchObject({
            message:
                'The provider answered the dispatch with an error that does not rule out a run (HTTP 409); Grant could not confirm whether it started a run. Its time limit has passed. Its executor has no way to look for it.',
            hint: 'Check the provider for a run before running the action again.'
        })
    })

    it('says of a redirected dispatch what gave it away', async () => {
        uncertain({
            timeoutAt: clock.now(),
            executorState: { dispatchedAt: clock.now().toISOString(), unexpectedStatus: 307 }
        })

        await reconcile({})

        expect(run().result?.error).toMatchObject({
            // Nothing here reads as if nothing started, and that is said once.
            message:
                'The provider redirected the dispatch (HTTP 307); Grant could not confirm whether it started a run. Its time limit has passed. Its executor has no way to look for it.',
            hint: expect.stringContaining('API URL')
        })
    })

    it.each([
        ['while it is still held', 2 * CORRELATION_WINDOW_MS, 'queued'],
        ['after it was timed out', HOUR, 'timed_out']
    ])('takes a result the workflow reports late, %s', async (_name, waited, status) => {
        const issued = await tokens.issue()
        uncertain({ callbackTokenHash: issued.hash, callbackTokenExpiresAt: at(HOUR + TOKEN_GRACE_MS) })
        clock.advance(waited)
        await reconcile({})
        expect(run().status).toBe(status)
        const callbacks = {
            results: runs,
            resultMode: async () => undefined,
            tokens,
            clock: storeClock(clock),
            onResultIssue: () => undefined
        }
        const authenticated = await authenticateRunToken(callbacks, 'r1', issued.token)
        if (!authenticated.ok) throw new Error(authenticated.detail)

        const finished = await finishRunByCallback(callbacks, authenticated.run, { status: 'succeeded' })

        expect(finished).toMatchObject({ ok: true })
        expect(run()).toMatchObject({ status: 'succeeded', dispatchUncertain: false })
    })

    it('is not ended by a lookup that stopping Grant cut short', async () => {
        uncertain()
        clock.advance(CORRELATION_WINDOW_MS)

        const outcome = await reconcile(
            { correlate: async () => Promise.reject(failure('cancelled')) },
            'provider_status',
            { abandoned: () => true }
        )

        expect(outcome).toEqual({ kind: 'skipped', status: 'stopped' })
        expect(run()).toMatchObject({ status: 'queued', dispatchUncertain: true, version: 1 })
    })
})
