// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    appendRunEventByCallback,
    authenticateRunToken,
    CANCELLED_UNCONFIRMED,
    type CallbackEventEvidence,
    type CallbackResultEvidence,
    type CallbackResultIssue,
    EVENTS_GRACE_MS,
    type EventInput,
    type FinishInput,
    finishRunByCallback
} from './run-callback.ts'
import { fakeTokens, fixedClock, type MemoryRuns, memoryRuns, storeClock } from './runs.fixtures.ts'

let clock: ReturnType<typeof fixedClock>
let runs: MemoryRuns
let ports: Parameters<typeof finishRunByCallback>[0]

const expiresAt = () => new Date(clock.now().getTime() + 3 * 3600_000)

/** Core is typed without web globals; every runtime it runs on has this one. */
declare const URL: new (url: string) => unknown

/** A test that expects issues takes them out; any other one must leave this empty. */
const issues: CallbackResultIssue[] = []
const onResultIssue = (issue: CallbackResultIssue) => {
    issues.push(issue)
}
afterEach(() => expect(issues.splice(0)).toEqual([]))

beforeEach(() => {
    clock = fixedClock()
    runs = memoryRuns(clock)
    ports = { results: runs, tokens: fakeTokens(), clock: storeClock(clock), onResultIssue }
    runs.add({
        id: 'r1',
        status: 'running',
        callbackTokenHash: 'hash(tok-1)',
        callbackTokenExpiresAt: expiresAt()
    })
})

const unauthenticated = { ok: false, status: 401, code: 'auth.unauthenticated' }
const unchecked = {
    ok: false,
    status: 503,
    code: 'run.busy',
    detail: 'Grant could not check the run token. Nothing was recorded; send it again.'
}

it.each(['hash', 'run', 'org'] as const)(
    'rejects authentication when the shared repository %s changes during verification',
    async (field) => {
        const stored = runs.runs.get('r1')
        if (!stored?.callbackTokenExpiresAt) throw new Error('test run has no credential')
        runs.getRunDetail = async () => stored
        const verify = ports.tokens.verify
        ports.tokens.verify = async (token, hash) => {
            switch (field) {
                case 'hash':
                    stored.callbackTokenHash = 'hash(tok-2)'
                    break
                case 'run':
                    stored.id = 'r2'
                    break
                case 'org':
                    stored.orgId = 'other-org'
                    break
            }
            return verify(token, hash)
        }
        expect(await authenticateRunToken(ports, 'r1', 'tok-1')).toMatchObject(unauthenticated)
    }
)

it('accepts a lifecycle update during verification when the credential is unchanged', async () => {
    const stored = runs.runs.get('r1')
    if (!stored) throw new Error('test run not found')
    stored.status = 'queued'
    runs.getRunDetail = async () => stored
    const verify = ports.tokens.verify
    ports.tokens.verify = async (token, hash) => {
        stored.status = 'running'
        stored.version++
        return verify(token, hash)
    }
    expect(await authenticateRunToken(ports, 'r1', 'tok-1')).toMatchObject({
        ok: true,
        run: { status: 'running', version: 2 }
    })
})

it('allows a case normalization only when supported by the token adapter', async () => {
    const stored = runs.runs.get('r1')
    if (!stored) throw new Error('test run not found')
    runs.getRunDetail = async () => stored
    stored.callbackTokenHash = 'HASH(TOK-1)'
    const verify = ports.tokens.verify
    ports.tokens.verify = async (token, hash) => {
        expect(hash).toBe('HASH(TOK-1)')
        stored.callbackTokenHash = 'hash(tok-1)'
        return verify(token, hash.toLowerCase())
    }
    expect(await authenticateRunToken(ports, 'r1', 'tok-1')).toMatchObject(unauthenticated)
    stored.callbackTokenHash = 'HASH(TOK-1)'
    ports.tokens.normalizeHash = (hash) => hash.toLowerCase()
    expect(await authenticateRunToken(ports, 'r1', 'tok-1')).toMatchObject({ ok: true })
})

it('uses the missing-run verifier input for unusable stored token hashes', async () => {
    const inputs: string[] = []
    const verify = ports.tokens.verify
    ports.tokens.verify = async (token, hash) => {
        inputs.push(hash.toLowerCase())
        return verify(token, hash)
    }
    expect(await authenticateRunToken(ports, 'missing', 'tok-1')).toMatchObject(unauthenticated)
    const run = runs.runs.get('r1')
    if (!run) throw new Error('test run not found')
    for (const hash of ['', new Uint8Array([0]) as unknown as string]) {
        run.callbackTokenHash = hash
        expect(await authenticateRunToken(ports, 'r1', 'tok-1')).toMatchObject(unauthenticated)
    }
    expect(inputs).toEqual(Array(3).fill(inputs[0]))
})

it('rejects unusable expiry values before authenticating a callback', async () => {
    const run = runs.runs.get('r1')
    if (!run) throw new Error('test run not found')
    for (const expiry of [null, new Date(Number.NaN), Infinity as unknown as Date]) {
        run.callbackTokenExpiresAt = expiry
        expect(await authenticateRunToken(ports, 'r1', 'tok-1')).toMatchObject(unauthenticated)
    }
    run.callbackTokenExpiresAt = expiresAt()
    // Date's internal timestamp is independent of its prototype (including Dates from another realm).
    Object.setPrototypeOf(run.callbackTokenExpiresAt, null)
    expect(await authenticateRunToken(ports, 'r1', 'tok-1')).toMatchObject({ ok: true })
})

it('writes the same clock instant that it uses to check the callback deadline', async () => {
    class OverriddenDate extends Date {
        override toISOString() {
            return '2099-01-01T00:00:00.000Z'
        }
    }
    const expected = clock.now()
    const currentPorts = { ...ports, clock: { now: async () => new OverriddenDate(expected) } }
    const auth = await authenticateRunToken(currentPorts, 'r1', 'tok-1')
    if (!auth.ok) throw new Error('test token should authenticate')
    expect(await appendRunEventByCallback(currentPorts, auth.run, { note: 'Started' })).toMatchObject({
        ok: true
    })
    expect(await finishRunByCallback(currentPorts, auth.run, { status: 'succeeded' })).toMatchObject({
        ok: true
    })
    expect(runs.runs.get('r1')?.finishedAt?.toISOString()).toBe(expected.toISOString())
    expect(runs.events.map((event) => event.at.toISOString())).toEqual([
        expected.toISOString(),
        expected.toISOString()
    ])
})

it('refuses events once the token expired after authentication', async () => {
    const auth = await authenticateRunToken(ports, 'r1', 'tok-1')
    if (!auth.ok) throw new Error('test token should authenticate')
    clock.advance(3 * 3600_000)
    expect(await appendRunEventByCallback(ports, auth.run, { note: 'Expired token' })).toMatchObject(
        unauthenticated
    )
    expect(runs.events).toHaveLength(0)
})

it('refuses events when the terminal grace period cannot be established', async () => {
    const run = runs.runs.get('r1')
    if (!run) throw new Error('test run not found')
    run.status = 'succeeded'
    run.finishedAt = new Date(NaN)
    runs.appendCallbackEvent = async () => {
        throw new Error('the store must not be called')
    }
    const auth = await authenticateRunToken(ports, 'r1', 'tok-1')
    if (!auth.ok) throw new Error('test token should authenticate')
    expect(await appendRunEventByCallback(ports, auth.run, { note: 'Invalid finish time' })).toMatchObject({
        ok: false,
        status: 409,
        detail: expect.stringContaining('finish time is invalid')
    })
    expect(runs.events).toHaveLength(0)
})

describe('authenticateRunToken when the run cannot be read', () => {
    const error = new Error('SELECT * FROM run: connection lost')

    beforeEach(() => {
        runs.getRunDetail = async () => {
            throw error
        }
    })

    it.each([
        ['a valid token', 'r1', 'tok-1'],
        ['a wrong token', 'r1', 'tok-9'],
        ['an unknown run', 'missing', 'tok-1']
    ])('gives the one retry answer for %s and reports it', async (_case, runId, token) => {
        expect(await authenticateRunToken(ports, runId, token)).toEqual(unchecked)
        expect(issues.splice(0)).toEqual([
            { kind: 'unread', operation: 'authenticate', runId, error, recorded: false }
        ])
    })

    it('answers the same when the issue hook throws', async () => {
        ports.onResultIssue = () => {
            throw new Error('the log is down')
        }
        expect(await authenticateRunToken(ports, 'r1', 'tok-1')).toEqual(unchecked)
    })
})

describe('callbacks when the database clock cannot be read', () => {
    const unread = (operation: string, runId = 'r1') => ({
        kind: 'unread',
        operation,
        runId,
        error: new Error('database clock unavailable'),
        recorded: false
    })
    const authenticated = async () => {
        const auth = await authenticateRunToken(ports, 'r1', 'tok-1')
        if (!auth.ok) throw new Error('test token should authenticate')
        return auth.run
    }

    it.each([
        ['a valid token', 'r1', 'tok-1'],
        ['a wrong token', 'r1', 'tok-9'],
        ['an unknown run', 'missing', 'tok-1'],
        ['an expired token', 'r2', 'tok-2']
    ])('gives the one retry answer for %s', async (_case, runId, token) => {
        runs.add({
            id: 'r2',
            status: 'running',
            callbackTokenHash: 'hash(tok-2)',
            callbackTokenExpiresAt: clock.now()
        })
        ports.clock = storeClock(clock, 1)

        expect(await authenticateRunToken(ports, runId, token)).toEqual(unchecked)
        expect(issues.splice(0)).toEqual([unread('authenticate', runId)])
    })

    it('records no result and asks for it again', async () => {
        const run = await authenticated()
        ports.clock = storeClock(clock, 1)

        expect(await finishRunByCallback(ports, run, { status: 'succeeded' })).toEqual(unchecked)
        expect(runs.runs.get('r1')).toMatchObject({ status: 'running', version: 1 })
        expect(runs.events).toEqual([])
        expect(issues.splice(0)).toEqual([unread('finish')])
    })

    it('adds no event and asks for it again', async () => {
        const run = await authenticated()
        ports.clock = storeClock(clock, 1)

        expect(await appendRunEventByCallback(ports, run, { note: 'x' })).toEqual(unchecked)
        expect(runs.events).toEqual([])
        expect(issues.splice(0)).toEqual([unread('events')])
    })

    it.each([new Date(Number.NaN), Infinity as unknown as Date])(
        'takes %s from the clock as a failed read, not as an expired token',
        async (sample) => {
            const run = await authenticated()
            ports.clock = { now: async () => sample }
            const error = new Error(
                'The database clock returned no usable time. Check the database server clock.'
            )
            const sends = {
                authenticate: () => authenticateRunToken(ports, 'r1', 'tok-1'),
                finish: () => finishRunByCallback(ports, run, { status: 'succeeded' }),
                events: () => appendRunEventByCallback(ports, run, { note: 'x' })
            }

            for (const [operation, send] of Object.entries(sends)) {
                expect(await send()).toEqual(unchecked)
                expect(issues.splice(0)).toEqual([{ ...unread(operation), error }])
            }
            expect(runs.events).toEqual([])
        }
    )

    it('says nothing was recorded when the clock fails after a refused write', async () => {
        // Read 1 checks the token, read 2 starts the write, read 3 follows the refusal.
        ports.clock = storeClock(clock, 3)
        runs.commitCallbackResult = async () => false

        expect(await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })).toEqual(unchecked)
        expect(runs.events).toEqual([])
        expect(issues.splice(0)).toEqual([unread('finish')])
    })

    it.each(['read back', 'not read back'])(
        'does not read the clock once the result is written and %s',
        async (after) => {
            const database = storeClock(clock, 3)
            ports.clock = database
            const run = await authenticated()
            const commit = runs.commitCallbackResult
            runs.commitCallbackResult = async (input) => {
                const won = await commit(input)
                if (after === 'not read back') runs.getRunDetail = async () => undefined
                return won
            }

            expect(await finishRunByCallback(ports, run, { status: 'succeeded' })).toMatchObject({
                ok: true,
                run: { status: 'succeeded', finishedAt: clock.now() }
            })
            expect(database.reads).toBe(2)
        }
    )

    it('reads the clock once after a refused write, for that check and the next attempt', async () => {
        const database = storeClock(clock)
        ports.clock = database
        runs.beforeCommit = () => {
            runs.beforeCommit = undefined
            const current = runs.runs.get('r1')
            if (!current) throw new Error('test run not found')
            current.version++
        }

        expect(await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })).toMatchObject({ ok: true })
        expect(database.reads).toBe(3)
    })
})

/** What the API does: the token first, then the request. */
async function finish(input: { runId: string; token: string } & FinishInput) {
    const { runId, token, ...rest } = input
    const auth = await authenticateRunToken(ports, runId, token)

    return auth.ok ? finishRunByCallback(ports, auth.run, rest) : auth
}

async function event(input: { runId: string; token: string } & EventInput) {
    const { runId, token, ...rest } = input
    const auth = await authenticateRunToken(ports, runId, token)

    return auth.ok ? appendRunEventByCallback(ports, auth.run, rest) : auth
}

describe('finishRunByCallback', () => {
    it('records the result reported with the run token', async () => {
        const result = await finish({
            runId: 'r1',
            token: 'tok-1',
            status: 'succeeded',
            note: 'Deployed v1.4.2',
            links: [{ label: 'Logs', url: 'https://ci/1' }]
        })

        expect(result).toMatchObject({ ok: true, run: { status: 'succeeded', finishedAt: clock.now() } })
        expect(runs.runs.get('r1')?.result).toEqual({
            conclusion: 'succeeded',
            note: 'Deployed v1.4.2',
            links: [{ label: 'Logs', url: 'https://ci/1' }]
        })
        expect(runs.events).toEqual([
            expect.objectContaining({
                type: 'status_changed',
                fromStatus: 'running',
                toStatus: 'succeeded',
                actor: 'run_token'
            })
        ])
        expect(JSON.stringify(runs.events)).not.toContain('tok-1')
    })

    it('accepts a result while the dispatch is still being correlated', async () => {
        runs.add({
            id: 'r2',
            status: 'queued',
            dispatchUncertain: true,
            callbackTokenHash: 'hash(tok-2)',
            callbackTokenExpiresAt: expiresAt()
        })

        expect(await finish({ runId: 'r2', token: 'tok-2', status: 'failed' })).toMatchObject({
            ok: true,
            run: { status: 'failed' }
        })
    })

    it('gives one answer for a wrong token, another run, a missing run and an expired token', async () => {
        runs.add({
            id: 'r2',
            status: 'running',
            callbackTokenHash: 'hash(tok-2)',
            callbackTokenExpiresAt: expiresAt()
        })
        runs.add({ id: 'r3', status: 'running' })

        const attempts = [
            { runId: 'r1', token: 'tok-9' },
            { runId: 'r1', token: 'tok-2' },
            { runId: 'missing', token: 'tok-1' },
            { runId: 'r3', token: 'tok-1' }
        ]

        for (const attempt of attempts) {
            expect(await finish({ ...attempt, status: 'succeeded' })).toEqual(
                expect.objectContaining(unauthenticated)
            )
        }

        clock.advance(3 * 3600_000)
        expect(await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })).toEqual(
            expect.objectContaining(unauthenticated)
        )
        expect(runs.runs.get('r1')?.status).toBe('running')
    })

    it('refuses a second result, and a result after another one won the race', async () => {
        await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })

        expect(await finish({ runId: 'r1', token: 'tok-1', status: 'failed' })).toMatchObject({
            ok: false,
            status: 409,
            code: 'run.invalid_transition',
            detail: expect.stringContaining('is succeeded')
        })

        runs.add({
            id: 'r2',
            status: 'running',
            callbackTokenHash: 'hash(tok-2)',
            callbackTokenExpiresAt: expiresAt()
        })
        runs.beforeCommit = () => {
            runs.setStatus('r2', 'cancelled')
        }
        expect(await finish({ runId: 'r2', token: 'tok-2', status: 'succeeded' })).toMatchObject({
            status: 409,
            detail: expect.stringContaining('Another result was recorded first')
        })
    })

    it('lets a real result replace a timeout, but not a cancel', async () => {
        runs.add({
            id: 'r2',
            status: 'timed_out',
            callbackTokenHash: 'hash(tok-2)',
            callbackTokenExpiresAt: expiresAt()
        })

        expect(await finish({ runId: 'r2', token: 'tok-2', status: 'cancelled' })).toMatchObject({
            status: 409
        })
        expect(await finish({ runId: 'r2', token: 'tok-2', status: 'succeeded' })).toMatchObject({
            ok: true,
            run: { status: 'succeeded' }
        })
        expect(runs.events.at(-1)).toMatchObject({ type: 'late_update', fromStatus: 'timed_out' })
    })
})

describe('finishRunByCallback after Grant gave up', () => {
    it('takes the real result of a dispatch it could not correlate, as a late update', async () => {
        runs.add({
            id: 'r2',
            status: 'dispatch_failed',
            dispatchUncertain: true,
            result: { error: { code: 'correlation_timeout', message: 'not found' } },
            callbackTokenHash: 'hash(tok-2)',
            callbackTokenExpiresAt: expiresAt()
        })

        expect(await finish({ runId: 'r2', token: 'tok-2', status: 'succeeded' })).toMatchObject({
            ok: true,
            run: { status: 'succeeded', dispatchUncertain: false, result: { conclusion: 'succeeded' } }
        })
        expect(runs.runs.get('r2')?.result).toEqual({ conclusion: 'succeeded' })
        expect(runs.events.at(-1)).toMatchObject({ type: 'late_update', fromStatus: 'dispatch_failed' })
    })

    it('refuses a run the provider refused outright', async () => {
        runs.add({
            id: 'r2',
            status: 'dispatch_failed',
            result: { error: { code: 'not_found', message: 'no workflow' } },
            callbackTokenHash: 'hash(tok-2)',
            callbackTokenExpiresAt: expiresAt()
        })

        expect(await finish({ runId: 'r2', token: 'tok-2', status: 'succeeded' })).toMatchObject({
            status: 409
        })
    })

    it('replaces the result of a timeout instead of merging into it', async () => {
        runs.add({
            id: 'r2',
            status: 'timed_out',
            result: {
                error: { code: 'timeout', message: 'too slow' },
                note: 'old',
                links: [{ label: 'a', url: 'u' }]
            },
            callbackTokenHash: 'hash(tok-2)',
            callbackTokenExpiresAt: expiresAt()
        })

        await finish({ runId: 'r2', token: 'tok-2', status: 'succeeded', note: 'done late' })
        expect(runs.runs.get('r2')?.result).toEqual({ conclusion: 'succeeded', note: 'done late' })
    })
})

describe('finishRunByCallback from queued', () => {
    it('clears the uncertain flag and fills started_at', async () => {
        runs.add({
            id: 'r2',
            status: 'queued',
            dispatchUncertain: true,
            callbackTokenHash: 'hash(tok-2)',
            callbackTokenExpiresAt: expiresAt()
        })

        await finish({ runId: 'r2', token: 'tok-2', status: 'failed' })
        expect(runs.runs.get('r2')).toMatchObject({
            status: 'failed',
            dispatchUncertain: false,
            startedAt: clock.now()
        })
    })

    it('names the status the run really left when it moved after the token check', async () => {
        const startedAt = new Date('2026-12-07T07:59:00Z')

        runs.add({
            id: 'r2',
            status: 'queued',
            callbackTokenHash: 'hash(tok-2)',
            callbackTokenExpiresAt: expiresAt()
        })
        runs.beforeCommit = () => {
            // The dispatch response lands between the token check and the update.
            runs.beforeCommit = undefined
            const current = runs.runs.get('r2')
            if (!current) throw new Error('test run not found')
            Object.assign(current, { status: 'running', version: current.version + 1, startedAt })
        }

        expect(await finish({ runId: 'r2', token: 'tok-2', status: 'succeeded' })).toMatchObject({ ok: true })
        expect(runs.events.at(-1)).toMatchObject({ fromStatus: 'running', toStatus: 'succeeded' })
        expect(runs.runs.get('r2')?.startedAt).toEqual(startedAt)
    })
})

describe('callbacks on a run cancelled while it might still have been working', () => {
    const cancelByHand = (code = CANCELLED_UNCONFIRMED) => {
        const current = runs.runs.get('r1')
        if (!current) throw new Error('test run not found')
        runs.setStatus('r1', 'cancelled')
        current.version++
        current.finishedAt = clock.now()
        current.result = { error: { code, message: 'Cancelled by a person.' } }
    }
    const report = { runId: 'r1', token: 'tok-1', status: 'succeeded' as const, note: 'shipped' }
    const noted = {
        ok: false,
        status: 409,
        code: 'run.invalid_transition',
        detail: 'Run #1 is cancelled. It was cancelled while it might still have been working, and stays cancelled. What you reported is noted on it.'
    }
    const late = { type: 'late_update', payload: { status: 'succeeded', note: 'shipped' } }

    it('keeps what finish reports, and leaves the run cancelled', async () => {
        cancelByHand()
        const before = { ...runs.runs.get('r1') }

        expect(await finish(report)).toEqual(noted)

        expect(runs.events).toMatchObject([late])
        expect(runs.runs.get('r1')).toEqual(before)
    })

    it('keeps it when the cancellation lands between the read and the write', async () => {
        runs.beforeCommit = () => {
            runs.beforeCommit = undefined
            cancelByHand()
        }

        expect(await finish(report)).toEqual(noted)

        expect(runs.events).toMatchObject([late])
    })

    it('keeps it when the cancellation lands during the last attempt', async () => {
        let writes = 0
        runs.beforeCommit = (input) => {
            const current = runs.runs.get('r1')
            if (!current) throw new Error('test run not found')
            if (++writes === 3) return cancelByHand()
            current.version++
            runs.setStatus('r1', input.from === 'running' ? 'queued' : 'running')
        }

        expect(await finish(report)).toEqual(noted)

        expect(writes).toBe(3)
        expect(runs.events).toMatchObject([late])
    })

    it('takes its events however late, where those of another cancelled run are too late', async () => {
        cancelByHand()
        clock.advance(EVENTS_GRACE_MS + 1)
        expect(await event({ runId: 'r1', token: 'tok-1', note: 'still here' })).toMatchObject({ ok: true })
        expect(runs.events).toMatchObject([{ type: 'callback_event', payload: { note: 'still here' } }])

        cancelByHand('cancelled_otherwise')
        clock.advance(EVENTS_GRACE_MS + 1)
        expect(await event({ runId: 'r1', token: 'tok-1', note: 'late' })).toMatchObject({ status: 409 })
        expect(await finish(report)).toMatchObject({ detail: expect.stringContaining('already recorded') })
        expect(runs.events).toHaveLength(1)
    })

    it('asks for the report again where it could not be noted', async () => {
        cancelByHand()
        runs.appendCallbackEvent = async () => {
            throw new Error('connection lost')
        }

        expect(await finish(report)).toMatchObject({
            status: 503,
            code: 'run.busy',
            detail: 'Grant could not confirm that it noted the reported result on run #1. Send it again; it may then be noted twice.'
        })

        expect(issues.splice(0)).toMatchObject([{ kind: 'unconfirmed', operation: 'finish' }])
    })
})

describe('finishRunByCallback while the run keeps changing', () => {
    it('asks for the result again instead of claiming one was recorded', async () => {
        runs.beforeCommit = (input) => {
            // Another writer moves the run every time, just before this update.
            const current = runs.runs.get('r1')
            if (!current) throw new Error('test run not found')
            current.version++
            runs.setStatus('r1', input.from === 'running' ? 'queued' : 'running')
        }

        expect(await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })).toMatchObject({
            ok: false,
            status: 503,
            code: 'run.busy',
            detail: expect.stringContaining('Nothing was recorded')
        })
        expect(runs.events).toEqual([])
    })

    it('says another result was recorded when the run settles during the last attempt', async () => {
        let writes = 0
        runs.beforeCommit = (input) => {
            const current = runs.runs.get('r1')
            if (!current) throw new Error('test run not found')
            current.version++
            const moved = input.from === 'running' ? 'queued' : 'running'
            runs.setStatus('r1', ++writes === 3 ? 'failed' : moved)
        }

        expect(await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })).toEqual({
            ok: false,
            status: 409,
            code: 'run.invalid_transition',
            detail: 'Run #1 is failed. Another result was recorded first.'
        })
        expect(writes).toBe(3)
        expect(runs.events).toEqual([])
    })

    it('does not finish another dispatch attempt when the credential changes before the write', async () => {
        runs.beforeCommit = () => {
            const current = runs.runs.get('r1')
            if (!current) throw new Error('test run not found')
            current.version++
            current.callbackTokenHash = 'hash(tok-2)'
        }
        expect(await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })).toMatchObject(
            unauthenticated
        )
        expect(runs.runs.get('r1')).toMatchObject({ status: 'running', result: null })
        expect(runs.events).toEqual([])
    })

    it('retries a concurrent write to the same attempt', async () => {
        const versions: number[] = []
        runs.beforeCommit = (write) => {
            versions.push(write.version)
            if (versions.length > 1) return
            const current = runs.runs.get('r1')
            if (!current) throw new Error('test run not found')
            current.version++
        }
        expect(await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })).toMatchObject({
            ok: true,
            run: { status: 'succeeded' }
        })
        expect(versions).toEqual([1, 2])
        expect(runs.events).toHaveLength(1)
    })

    it('rejects a credential that expires while processing the callback', async () => {
        const auth = await authenticateRunToken(ports, 'r1', 'tok-1')
        if (!auth.ok) throw new Error('test credential not accepted')
        clock.advance(3 * 3600_000)
        expect(await finishRunByCallback(ports, auth.run, { status: 'succeeded' })).toMatchObject(
            unauthenticated
        )
        expect(runs.events).toEqual([])
    })

    it('does not request another retry when the credential expires during the final collision', async () => {
        let writes = 0
        runs.beforeCommit = () => {
            const current = runs.runs.get('r1')
            if (!current) throw new Error('test run not found')
            current.version++
            if (++writes === 3) clock.advance(3 * 3600_000)
        }
        expect(await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })).toMatchObject(
            unauthenticated
        )
        expect(writes).toBe(3)
        expect(runs.events).toEqual([])
    })

    it('answers 401, not a crash, when the run disappears in between', async () => {
        runs.beforeCommit = () => {
            runs.runs.delete('r1')
        }

        expect(await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })).toEqual(
            expect.objectContaining(unauthenticated)
        )
    })
})

describe('finishRunByCallback through the guarded writer', () => {
    it('sends the store the evidence it read, with the exact stored hash', async () => {
        const run = runs.runs.get('r1')
        if (!run) throw new Error('test run not found')
        run.callbackTokenHash = 'HASH(TOK-1)'
        const verify = ports.tokens.verify
        ports.tokens.normalizeHash = (hash) => hash.toLowerCase()
        ports.tokens.verify = (token, hash) => verify(token, hash.toLowerCase())
        const evidence: CallbackResultEvidence[] = []
        const commit = runs.commitCallbackResult
        runs.commitCallbackResult = async (input) => {
            evidence.push(input)
            return commit(input)
        }

        expect(
            await finish({
                runId: 'r1',
                token: 'tok-1',
                status: 'succeeded',
                note: 'done',
                links: [{ label: 'Logs', url: 'https://ci/1' }]
            })
        ).toMatchObject({ ok: true, run: { status: 'succeeded' } })
        expect(evidence).toEqual([
            {
                runId: 'r1',
                orgId: 'org',
                projectId: 'project',
                releaseId: 'release',
                version: 1,
                from: 'running',
                to: 'succeeded',
                hash: 'HASH(TOK-1)',
                expiresAt: run.guardedCallbackDeadline,
                note: 'done',
                links: [{ label: 'Logs', url: 'https://ci/1' }]
            }
        ])
    })

    it('records nothing when the store clock says the credential expired', async () => {
        // The check accepts the token. The store, judging it three hours later, does not.
        const expires = new Date('2026-12-07T10:00:00Z')

        runs = memoryRuns(fixedClock('2026-12-07T11:00:00Z'))
        runs.add({
            id: 'r1',
            status: 'running',
            callbackTokenHash: 'hash(tok-1)',
            callbackTokenExpiresAt: expires
        })
        ports = { results: runs, tokens: fakeTokens(), clock: storeClock(clock), onResultIssue }

        expect(await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })).toEqual(
            expect.objectContaining(unauthenticated)
        )
        expect(runs.runs.get('r1')).toMatchObject({ status: 'running', version: 1, result: null })
        expect(runs.events).toEqual([])
        expect(issues.splice(0)).toEqual([{ kind: 'refused', operation: 'finish', runId: 'r1' }])
    })

    it('answers 401 and records nothing when the store refuses what the checks here allow', async () => {
        // The run's project or release moved: the store decides.
        runs.commitCallbackResult = async () => false

        expect(await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })).toEqual(
            expect.objectContaining(unauthenticated)
        )
        expect(runs.runs.get('r1')).toMatchObject({ status: 'running', version: 1, result: null })
        expect(runs.events).toEqual([])
        expect(issues.splice(0)).toEqual([{ kind: 'refused', operation: 'finish', runId: 'r1' }])
    })

    it('refuses a deadline the store cannot compare exactly, without writing', async () => {
        const run = runs.runs.get('r1')
        if (!run) throw new Error('test run not found')
        run.guardedCallbackDeadline = null
        runs.commitCallbackResult = async () => {
            throw new Error('the store must not be called')
        }

        expect(await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })).toEqual(
            expect.objectContaining(unauthenticated)
        )
        expect(runs.runs.get('r1')?.status).toBe('running')
        expect(runs.events).toEqual([])
        expect(issues.splice(0)).toEqual([{ kind: 'refused', operation: 'finish', runId: 'r1' }])
    })

    it('asks for the result again when the store rolled back for contention', async () => {
        const error = Object.assign(new Error('canceling statement due to lock timeout'), {
            code: 'run.busy'
        })
        runs.commitCallbackResult = async () => {
            throw error
        }

        expect(await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })).toMatchObject({
            ok: false,
            status: 503,
            code: 'run.busy',
            detail: 'Run #1 was busy. Nothing was recorded; send it again.'
        })
        expect(runs.runs.get('r1')?.status).toBe('running')
        expect(runs.events).toEqual([])
        expect(issues.splice(0)).toEqual([{ kind: 'unconfirmed', operation: 'finish', runId: 'r1', error }])
    })

    it('does not claim an outcome, or repeat the error, when the store fails', async () => {
        const error = new Error('connect ECONNREFUSED 10.0.0.5:5432')
        runs.commitCallbackResult = async () => {
            throw error
        }

        const result = await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })

        expect(result).toMatchObject({ ok: false, status: 503, code: 'run.busy' })
        expect(JSON.stringify(result)).not.toContain('ECONNREFUSED')
        expect(result.ok ? '' : result.detail).toBe(
            'Grant could not confirm that it recorded the result for run #1. Send it again: a result already recorded is kept, not replaced.'
        )
        expect(issues.splice(0)).toEqual([{ kind: 'unconfirmed', operation: 'finish', runId: 'r1', error }])
    })

    it.each(['projectId', 'releaseId'] as const)(
        'records nothing on a run whose %s changes mid-request',
        async (field) => {
            runs.beforeCommit = () => {
                runs.beforeCommit = undefined
                const current = runs.runs.get('r1')
                if (!current) throw new Error('test run not found')
                current[field] = 'moved'
                current.version++
            }

            expect(await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })).toEqual(
                expect.objectContaining(unauthenticated)
            )
            expect(runs.runs.get('r1')).toMatchObject({ status: 'running', result: null })
            expect(runs.events).toEqual([])
        }
    )

    it('answers the same when the issue hook throws', async () => {
        const kinds: string[] = []
        ports.onResultIssue = (issue) => {
            kinds.push(issue.kind)
            throw new Error('the log is down')
        }
        const send = () => finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })
        const run = runs.runs.get('r1')
        if (!run) throw new Error('test run not found')

        runs.commitCallbackResult = async () => {
            throw new Error('connection lost')
        }
        expect(await send()).toMatchObject({ ok: false, status: 503, code: 'run.busy' })
        runs.commitCallbackResult = async () => false
        expect(await send()).toMatchObject(unauthenticated)
        run.guardedCallbackDeadline = null
        expect(await send()).toMatchObject(unauthenticated)
        expect(kinds).toEqual(['unconfirmed', 'refused', 'refused'])
    })

    it.each(['records', 'throws'] as const)(
        'reports a recorded result as recorded when reading it back fails and the hook %s',
        async (hook) => {
            const error = new Error('connection lost')
            const read = runs.getRunDetail
            let reads = 0
            runs.getRunDetail = async (id) => {
                if (++reads > 1) throw error
                return read(id)
            }
            if (hook === 'throws') {
                ports.onResultIssue = (issue) => {
                    issues.push(issue)
                    throw new Error('the log is down')
                }
            }

            expect(
                await finish({ runId: 'r1', token: 'tok-1', status: 'failed', note: 'boom' })
            ).toMatchObject({
                ok: true,
                run: { id: 'r1', status: 'failed', result: { conclusion: 'failed', note: 'boom' } }
            })
            expect(runs.events).toHaveLength(1)
            expect(issues.splice(0)).toEqual([
                { kind: 'unread', operation: 'finish', runId: 'r1', error, recorded: true }
            ])
        }
    )

    it('asks for the result again when the run cannot be read after a refused write', async () => {
        const error = new Error('connection lost')
        const read = runs.getRunDetail
        let reads = 0
        runs.getRunDetail = async (id) => {
            if (++reads > 1) throw error
            return read(id)
        }
        runs.commitCallbackResult = async () => false

        expect(await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })).toEqual({
            ok: false,
            status: 503,
            code: 'run.busy',
            detail: 'Grant could not read run #1 again. Nothing was recorded; send it again.'
        })
        expect(issues.splice(0)).toEqual([
            { kind: 'unread', operation: 'finish', runId: 'r1', error, recorded: false }
        ])
    })

    it('answers without waiting for the issue hook', async () => {
        ports.onResultIssue = () => new Promise<void>(() => {})
        runs.commitCallbackResult = async () => false

        expect(await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })).toMatchObject(
            unauthenticated
        )
    })

    it('answers the same when the issue hook rejects, and leaves no rejection unhandled', async () => {
        type Listener = (reason: unknown) => void
        // Core compiles without Node's types; the tests run on Node.
        const node = globalThis as unknown as {
            process: Record<'on' | 'off', (event: 'unhandledRejection', listener: Listener) => void>
            setTimeout(done: (value: unknown) => void, ms: number): void
        }
        const unhandled: unknown[] = []
        const track: Listener = (reason) => unhandled.push(reason)
        ports.onResultIssue = async () => {
            throw new Error('the log is down')
        }
        runs.commitCallbackResult = async () => {
            throw new Error('connection lost')
        }

        node.process.on('unhandledRejection', track)
        try {
            expect(await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })).toMatchObject({
                ok: false,
                status: 503,
                code: 'run.busy'
            })
            // Node reports an unhandled rejection once the microtasks have drained.
            await new Promise((resolve) => node.setTimeout(resolve, 0))
        } finally {
            node.process.off('unhandledRejection', track)
        }
        expect(unhandled).toEqual([])
    })
})

describe('callbacks on a run deleted mid-request', () => {
    it('still reports a recorded result as recorded', async () => {
        const read = runs.getRunDetail
        let reads = 0

        // The token check reads the run; after the update wins, the re-read finds nothing.
        runs.getRunDetail = async (id) => (++reads > 1 ? undefined : read(id))

        expect(await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })).toMatchObject({
            ok: true,
            run: { id: 'r1', status: 'succeeded' }
        })
    })

    it('does not claim an event was added when nothing was saved', async () => {
        const auth = await authenticateRunToken(ports, 'r1', 'tok-1')
        if (!auth.ok) throw new Error('test token should authenticate')
        runs.runs.delete('r1')

        expect(await appendRunEventByCallback(ports, auth.run, { note: 'x' })).toMatchObject(unauthenticated)
        expect(runs.events).toEqual([])
        expect(issues.splice(0)).toEqual([{ kind: 'refused', operation: 'events', runId: 'r1' }])
    })
})

describe('appendRunEventByCallback', () => {
    it('adds notes while the run is active and for 15 minutes after it finished', async () => {
        expect(await event({ runId: 'r1', token: 'tok-1', note: 'Building' })).toMatchObject({
            ok: true
        })
        await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded' })

        clock.advance(EVENTS_GRACE_MS)
        expect(
            await event({
                runId: 'r1',
                token: 'tok-1',
                links: [{ label: 'Log', url: 'u' }]
            })
        ).toMatchObject({ ok: true })

        clock.advance(1)
        expect(await event({ runId: 'r1', token: 'tok-1', note: 'late' })).toMatchObject({
            status: 409,
            detail: expect.stringContaining('more than 15 minutes ago')
        })
        expect(runs.events.filter((e) => e.type === 'callback_event').map((e) => e.payload)).toEqual([
            { note: 'Building' },
            { links: [{ label: 'Log', url: 'u' }] }
        ])
    })

    it('refuses a wrong token', async () => {
        expect(await event({ runId: 'r1', token: 'nope', note: 'x' })).toEqual(
            expect.objectContaining(unauthenticated)
        )
        expect(runs.events).toEqual([])
    })
})

describe('credentials in a report', () => {
    // Joined at run time, so that the repository holds no token a secret scanner would find.
    const token = `grant_run_${'A'.repeat(49)}`
    const report = {
        note: `tail: GRANT_TOKEN=${token}`,
        links: [
            { label: token, url: `https://ci:${token}@ci.acme.test/log` },
            { label: 'User', url: `https://${token}@ci.acme.test/log` },
            { label: 'Path', url: `https://ci.acme.test/${token}/log` },
            { label: 'Query', url: `https://ci.acme.test/log?key=${token}&page=2` },
            { label: 'Fragment', url: `https://ci.acme.test/log#${token}` }
        ]
    }
    const marker = '[REDACTED:grant-token]'
    const redacted = {
        note: `tail: GRANT_TOKEN=${marker}`,
        links: [
            { label: marker, url: `https://ci:${marker}@ci.acme.test/log` },
            { label: 'User', url: `https://${marker}@ci.acme.test/log` },
            { label: 'Path', url: `https://ci.acme.test/${marker}/log` },
            { label: 'Query', url: `https://ci.acme.test/log?key=${marker}&page=2` },
            { label: 'Fragment', url: `https://ci.acme.test/log#${marker}` }
        ]
    }

    it('are replaced in what finish stores and returns', async () => {
        const result = await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded', ...report })

        expect(result).toMatchObject({ ok: true, run: { result: redacted } })
        expect(runs.runs.get('r1')?.result).toEqual({ conclusion: 'succeeded', ...redacted })
        expect(runs.events.map((e) => e.payload)).toEqual([{ source: 'callback', ...redacted }])
        for (const { url } of redacted.links) expect(() => new URL(url)).not.toThrow()
    })

    it('are replaced in the run returned when it cannot be read back', async () => {
        const read = runs.getRunDetail
        const commit = runs.commitCallbackResult
        runs.commitCallbackResult = async (input) => {
            const won = await commit(input)
            runs.getRunDetail = async () => {
                throw new Error('connection lost')
            }
            return won
        }
        const result = await finish({ runId: 'r1', token: 'tok-1', status: 'succeeded', ...report })
        runs.getRunDetail = read

        expect(result).toMatchObject({ ok: true, run: { result: { conclusion: 'succeeded', ...redacted } } })
        expect(JSON.stringify(result)).not.toContain(token)
        expect(issues.splice(0)).toMatchObject([{ kind: 'unread', recorded: true }])
    })

    it('are replaced in what an event stores', async () => {
        expect(await event({ runId: 'r1', token: 'tok-1', ...report })).toMatchObject({ ok: true })
        expect(runs.events.map((e) => e.payload)).toEqual([redacted])
    })
})

describe('appendRunEventByCallback through the guarded writer', () => {
    const send = () => event({ runId: 'r1', token: 'tok-1', note: 'x' })
    const stored = () => {
        const run = runs.runs.get('r1')
        if (!run) throw new Error('test run not found')
        return run
    }

    it('sends the store the exact stored hash, and no version or status', async () => {
        const run = stored()
        run.callbackTokenHash = 'HASH(TOK-1)'
        const verify = ports.tokens.verify
        ports.tokens.normalizeHash = (hash) => hash.toLowerCase()
        ports.tokens.verify = (token, hash) => verify(token, hash.toLowerCase())
        const evidence: CallbackEventEvidence[] = []
        runs.appendCallbackEvent = async (input) => {
            evidence.push(input)
            return 'added'
        }
        const links = [{ label: 'Logs', url: 'https://ci/1' }]

        expect(await event({ runId: 'r1', token: 'tok-1', note: 'x', links })).toMatchObject({ ok: true })
        expect(evidence).toEqual([
            {
                runId: 'r1',
                orgId: 'org',
                projectId: 'project',
                releaseId: 'release',
                hash: 'HASH(TOK-1)',
                expiresAt: run.guardedCallbackDeadline,
                note: 'x',
                links
            }
        ])
    })

    it.each([
        ['an hour ahead of', 3600_000, 5, { ok: true }],
        ['an hour behind', -3600_000, 20, { ok: false, status: 409 }]
    ])('leaves the grace to the store when this clock is %s it', async (_case, skew, minutes, expected) => {
        Object.assign(stored(), {
            status: 'succeeded',
            finishedAt: new Date(clock.now().getTime() - minutes * 60_000)
        })
        ports.clock = storeClock(fixedClock(new Date(clock.now().getTime() + skew).toISOString()))

        expect(await send()).toMatchObject(expected)
    })

    it.each(['failed', 'running'] as const)(
        'answers 409 without a status when the store says a run read as %s is late',
        async (status) => {
            stored().status = status
            runs.appendCallbackEvent = async () => 'late'

            expect(await send()).toEqual({
                ok: false,
                status: 409,
                code: 'run.invalid_transition',
                detail: 'Run #1 finished more than 15 minutes ago and takes no more events.'
            })
        }
    )

    it.each(['the store refuses', 'the deadline cannot be compared'])(
        'answers 401 and reports it when %s',
        async (cause) => {
            let calls = 0
            runs.appendCallbackEvent = async () => {
                calls++
                return 'refused'
            }
            const unusable = cause === 'the deadline cannot be compared'
            if (unusable) stored().guardedCallbackDeadline = null

            expect(await send()).toMatchObject(unauthenticated)
            expect(calls).toBe(unusable ? 0 : 1)
            expect(issues.splice(0)).toEqual([{ kind: 'refused', operation: 'events', runId: 'r1' }])
        }
    )

    it.each([
        [
            'rolled back for contention',
            Object.assign(new Error('lock timeout'), { code: 'run.busy' }),
            'Run #1 was busy. Nothing was recorded; send it again.'
        ],
        [
            'cannot say whether it wrote',
            new Error('connect ECONNREFUSED 10.0.0.5:5432'),
            'Grant could not confirm that it added the event to run #1. Send it again; it may then appear twice.'
        ]
    ])('asks for the event again when the store %s', async (_case, error, detail) => {
        runs.appendCallbackEvent = async () => {
            throw error
        }

        expect(await send()).toEqual({ ok: false, status: 503, code: 'run.busy', detail })
        expect(issues.splice(0)).toEqual([{ kind: 'unconfirmed', operation: 'events', runId: 'r1', error }])
    })

    it('answers the same when the issue hook throws', async () => {
        ports.onResultIssue = () => {
            throw new Error('the log is down')
        }
        runs.appendCallbackEvent = async () => 'refused'
        expect(await send()).toMatchObject(unauthenticated)
        runs.appendCallbackEvent = async () => {
            throw new Error('connection lost')
        }
        expect(await send()).toMatchObject({ ok: false, status: 503, code: 'run.busy' })
    })
})
