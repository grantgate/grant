// SPDX-License-Identifier: Apache-2.0
// At most one dispatch of a run, whatever dies when; and nothing kept or said that holds a credential.

import { http as httpModule } from '@grantgate/connector-http'
import {
    base64UrlEncode,
    type ConnectorContext,
    ConnectorError,
    type ConnectorModule,
    type DispatchRequest,
    type DispatchResult
} from '@grantgate/connector-sdk'
import { FakeNetworkFailure } from '@grantgate/connector-sdk/testing'
import { IN_FLIGHT_GRACE_MS } from '@grantgate/core'
import { LOCK_SECONDS, type Transition } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DeferJob, JOB_TIMEOUT_MS } from './jobs.ts'
import { exec, setUp, store, tearDown } from './run-decision.fixtures.ts'
import {
    actionFor,
    beforeGitHub,
    connect,
    deliver,
    eventsOf,
    everythingKept,
    forgetRetryDeadline,
    github,
    HTTP_URL,
    handlerWith,
    issued,
    job,
    later,
    logs,
    PROVIDERS,
    type Provider,
    queueClock,
    queuedFor,
    queuedRun,
    redeliver,
    run,
    SECRET,
    sends,
    startProviders,
    target,
    tokens
} from './run-dispatch-job.fixtures.ts'
import type { RunDispatchJobOptions } from './run-dispatch-job.ts'

beforeEach(async () => {
    await setUp()
    await startProviders()
})
afterEach(tearDown)

const died = () => new Error('the process died here')
/** The store, with `write` around every write of a run. */
const writing = (
    write: (change: Transition, real: () => Promise<boolean>) => Promise<boolean>
): Partial<RunDispatchJobOptions> => ({
    store: { ...store, transition: (change) => write(change, () => store.transition(change)) },
    // A wait passes on the queue's clock, which says how much of the job's claim is left.
    pause: async (ms) => later(ms)
})
/** The claim is the write that marks a queued run as possibly sent and gives it a token. */
const isClaim = (change: Transition) =>
    change.to === 'queued' && change.patch?.dispatchUncertain === true && !!change.patch.callbackTokenHash

/** Act as the provider gets the request, before it answers. */
function whenItArrives(provider: Provider, act: () => void) {
    if (provider === 'github') beforeGitHub.act = act
    else
        target.answer = () => {
            act()
            return new Response(null, { status: 202 })
        }
}

describe.each(PROVIDERS)('a delivery to %s that dies', (provider) => {
    const next = async () => {
        redeliver()
        await deliver()
    }

    it('before the claim leaves the run to be sent by the next', async () => {
        const runId = await queuedFor(provider)

        await deliver(
            writing(async (change, real) => {
                if (isClaim(change)) throw died()
                return real()
            })
        )

        expect(sends(provider)).toBe(0)
        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: false, version: 1 })
        await next()
        await next()
        expect(sends(provider)).toBe(1)
    })

    it('after the claim sends nothing, now or later', async () => {
        const runId = await queuedFor(provider)
        let dead = false
        const claiming = writing(async (change, real) => {
            if (dead) throw died()
            const written = await real()
            dead = isClaim(change)
            if (dead) throw died()
            return written
        })

        // A dead process reads nothing either.
        const getRunDetail = async (id: string) => {
            if (dead) throw died()
            return store.getRunDetail(id)
        }
        await deliver({ ...claiming, store: { ...(claiming.store as typeof store), getRunDetail } })
        await next()

        expect(sends(provider)).toBe(0)
        // The reconciler's: it looks for the run, and says it never found one.
        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })
    })

    it('after a claim that was written and not answered, gives it back and sends once', async () => {
        const runId = await queuedFor(provider)
        let lost = false

        await deliver(
            writing(async (change, real) => {
                const written = await real()
                if (!isClaim(change) || lost) return written
                lost = true
                throw died()
            })
        )

        expect(sends(provider)).toBe(0)
        const released = { status: 'queued', dispatchUncertain: false, callbackTokenHash: null }
        expect(await run(runId)).toMatchObject(released)
        forgetRetryDeadline()
        await next()
        await next()
        expect(sends(provider)).toBe(1)
        expect(await run(runId)).toMatchObject({ status: 'running' })
    })

    it('after sending, before the answer is recorded, never sends again', async () => {
        const runId = await queuedFor(provider)

        await deliver(
            writing(async (change, real) => {
                if (isClaim(change)) return real()
                throw died()
            })
        )
        await next()
        await next()

        expect(sends(provider)).toBe(1)
        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })
    })

    it('after recording, before its job is completed, sends nothing more', async () => {
        const runId = await queuedFor(provider)

        await deliver()
        // As a process that died before it completed the job leaves it: claimed, and the claim lapsed.
        exec("UPDATE job SET status = 'running', locked_until = ?", new Date(0).toISOString())
        later(LOCK_SECONDS * 1000)
        await deliver()

        expect(sends(provider)).toBe(1)
        expect(await run(runId)).toMatchObject({ status: 'running' })
        expect(await job()).toMatchObject({ status: 'succeeded' })
    })

    it('runs beside another delivery of the same job, and one of them sends', async () => {
        await queuedFor(provider)
        const delivered = await job()
        const handler = handlerWith()
        const signal = new AbortController().signal

        await Promise.all([handler(delivered, { signal }), handler(delivered, { signal })])

        expect(sends(provider)).toBe(1)
    })
})

describe.each(PROVIDERS)('a job for %s told to stop', (provider) => {
    const stopping = new DOMException('The server is stopping.', 'AbortError')

    it('before the claim leaves the run untouched and keeps its attempt', async () => {
        const runId = await queuedFor(provider)
        const stop = new AbortController()
        const handler = handlerWith({
            store: {
                ...store,
                getRunPeople: async (...args) => {
                    stop.abort(stopping)
                    return store.getRunPeople(...args)
                }
            }
        })

        await expect(handler(await job(), { signal: stop.signal })).rejects.toBeInstanceOf(DeferJob)

        expect(sends(provider)).toBe(0)
        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: false, version: 1 })
        expect(await eventsOf(runId)).not.toContainEqual(['dispatch_attempt', expect.anything()])
    })

    it('after the claim, before anything left, gives the claim back', async () => {
        const runId = await queuedFor(provider)
        const stop = new AbortController()
        const handler = handlerWith({
            tokens: {
                ...tokens,
                issue: async () => {
                    stop.abort(stopping)
                    return tokens.issue()
                }
            }
        })

        await expect(handler(await job(), { signal: stop.signal })).rejects.toBeInstanceOf(DeferJob)

        expect(sends(provider)).toBe(0)
        expect(await run(runId)).toMatchObject({
            status: 'queued',
            dispatchUncertain: false,
            callbackTokenHash: null
        })
    })

    /** A delivery told to stop, or out of time, after its claim and before anything left. */
    const cutShort = async (why: DOMException) => {
        const stop = new AbortController()
        const handler = handlerWith({
            tokens: {
                ...tokens,
                issue: async () => {
                    stop.abort(why)
                    return tokens.issue()
                }
            }
        })

        await expect(handler(await job(), { signal: stop.signal })).rejects.toBeInstanceOf(DeferJob)
        forgetRetryDeadline()
    }

    it('costs the run no attempt, however often it happens', async () => {
        const runId = await queuedFor(provider)

        for (let stops = 0; stops < 5; stops++) await cutShort(stopping)

        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: false })
        redeliver()
        await deliver()
        expect(sends(provider)).toBe(1)
        expect(await run(runId)).toMatchObject({ status: 'running' })
    })

    it('ends the run when it is the job that keeps running out of time', async () => {
        const runId = await queuedFor(provider)
        const outOfTime = new DOMException('The operation timed out.', 'TimeoutError')

        for (let claims = 0; claims < 3; claims++) await cutShort(outOfTime)
        const last = new AbortController()
        await handlerWith({
            tokens: {
                ...tokens,
                issue: async () => {
                    last.abort(outOfTime)
                    return tokens.issue()
                }
            }
        })(await job(), { signal: last.signal })

        expect(await run(runId)).toMatchObject({
            status: 'dispatch_failed',
            result: {
                error: {
                    code: 'timeout',
                    message: 'The time a job has ran out before this run could be sent, so nothing was sent.',
                    hint: expect.stringContaining('request the run again')
                }
            }
        })
        expect(sends(provider)).toBe(0)
    })

    it('after the request left never says it was not sent', async () => {
        const runId = await queuedFor(provider)
        const stop = new AbortController()
        whenItArrives(provider, () => {
            stop.abort(stopping)
            throw new FakeNetworkFailure('timeout')
        })
        // GitHub's fake is asked before it is reached: fail there, as a connection cut mid-way would.
        if (provider === 'github') {
            beforeGitHub.act = () => stop.abort(stopping)
            github.failNext('dispatch', { network: 'timeout', afterAccept: true })
        }

        await handlerWith()(await job(), { signal: stop.signal })

        expect(sends(provider)).toBe(1)
        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })
        redeliver()
        await deliver()
        expect(sends(provider)).toBe(1)
    })
})

type Speak = (request: DispatchRequest, ctx: ConnectorContext) => Promise<DispatchResult>

/** The HTTP connector with its call replaced. */
const saying = (speak: Speak): Partial<RunDispatchJobOptions> => {
    const module: ConnectorModule = {
        ...httpModule,
        create: (ctx) => ({
            executors: { 'http.request': { dispatch: (request) => speak(request, ctx), validate: () => [] } }
        })
    }
    return { modules: new Map([['http', module]]) }
}

describe('a request cancelled by a stop', () => {
    const cancelled = async (sentToProvider: 'no' | 'unknown', stops: boolean) => {
        const runId = await queuedFor('http')
        const stop = new AbortController()
        const handler = handlerWith(
            saying(async () => {
                if (stops) stop.abort(new DOMException('Stopping.', 'AbortError'))
                // What SafeFetch throws for a request whose signal fired.
                throw new ConnectorError('cancelled', 'The request was cancelled.', {
                    retryable: false,
                    sentToProvider
                })
            })
        )
        await handler(await job(), { signal: stop.signal }).catch((error) => {
            expect(error).toBeInstanceOf(DeferJob)
        })
        expect(await eventsOf(runId)).toContainEqual(['dispatch_attempt', { attempt: 1 }])
        return run(runId)
    }

    it('is tried again when it never left', async () => {
        expect(await cancelled('no', true)).toMatchObject({ status: 'queued', dispatchUncertain: false })
    })

    it('is left to the reconciler when it may have', async () => {
        expect(await cancelled('unknown', true)).toMatchObject({ status: 'queued', dispatchUncertain: true })
    })

    it('ends the run when Grant was not stopping', async () => {
        expect(await cancelled('no', false)).toMatchObject({ status: 'dispatch_failed' })
    })
})

describe('a stop seen before the claim', () => {
    const stopped = async (override: (stop: () => void) => Partial<RunDispatchJobOptions>) => {
        const stop = new AbortController()
        const handler = handlerWith(override(() => stop.abort(new DOMException('Stopping.', 'AbortError'))))

        await expect(handler(await job(), { signal: stop.signal })).rejects.toBeInstanceOf(DeferJob)
    }
    const stoppingAtAdmission = (stop: () => void): Partial<RunDispatchJobOptions> => ({
        store: {
            ...store,
            getRunAdmission: async (...args) => {
                stop()
                return store.getRunAdmission(...args)
            }
        }
    })

    it('counts against the job when it is its time that ran out, so that one that never fits ends', async () => {
        const runId = await queuedFor('github')
        const stop = new AbortController()
        const outOfTime = new DOMException('The operation timed out.', 'TimeoutError')
        const handler = handlerWith({
            store: {
                ...store,
                getRunPeople: async (...args) => {
                    stop.abort(outOfTime)
                    return store.getRunPeople(...args)
                }
            }
        })

        // Thrown as the runner knows it: it records a timeout, and the claim counts.
        await expect(handler(await job(), { signal: stop.signal })).rejects.toBe(outOfTime)

        expect(await run(runId)).toMatchObject({ status: 'queued', version: 1 })
        expect(sends('github')).toBe(0)
        // The runner says so itself: nothing here failed.
        expect(logs).toEqual([])
    })

    it('takes no claim when it comes between the reads and the claim', async () => {
        const runId = await queuedFor('github')
        let read = false

        await stopped((stop) => ({
            store: {
                ...store,
                getRunPeople: async (...args) => {
                    read = true
                    return store.getRunPeople(...args)
                },
                // dispatchRun asks the time before it claims.
                databaseTime: async () => {
                    if (read) stop()
                    return store.databaseTime()
                }
            }
        }))

        expect(await run(runId)).toMatchObject({ status: 'queued', version: 1 })
        expect(sends('github')).toBe(0)
    })

    it('writes nothing, though the run would have been refused', async () => {
        const runId = await queuedFor('github')
        exec("UPDATE release SET status = 'superseded', row_version = row_version + 1")

        await stopped(stoppingAtAdmission)

        expect(await run(runId)).toMatchObject({ status: 'queued', version: 1 })
    })

    it('does not end a run it could not judge, however long it has waited', async () => {
        const runId = await queuedFor('github')
        exec('UPDATE run SET updated_at = ?', new Date(0).toISOString())

        await stopped((stop) => ({
            store: {
                ...store,
                getRunPeople: async () => {
                    stop()
                    throw died()
                }
            }
        }))

        expect(await run(runId)).toMatchObject({ status: 'queued', version: 1 })
    })

    it('does not give up on a run on the last claim of its job', async () => {
        const runId = await queuedFor('github')
        exec('UPDATE job SET attempts = max_attempts')

        await stopped((stop) => ({
            store: {
                ...store,
                getRunDetail: async (id) => {
                    stop()
                    return store.getRunDetail(id)
                }
            }
        }))

        expect(await run(runId)).toMatchObject({ status: 'queued', version: 1 })
    })
})

describe.each(PROVIDERS)('a server paused between claiming a run for %s and sending it', (provider) => {
    /**
     * A server whose machine stood still once the claim was written: `after` acts then, and `databaseTime` is
     * what the database says from then on. No timer of the job has fired.
     */
    function claiming(
        after: () => void,
        databaseTime: () => Promise<Date> = () => store.databaseTime()
    ): Partial<RunDispatchJobOptions> {
        let claimed = false
        const options = writing(async (change, real) => {
            const written = await real()
            if (written && isClaim(change)) {
                claimed = true
                after()
            }
            return written
        })
        const read = () => (claimed ? databaseTime() : store.databaseTime())
        return { ...options, store: { ...(options.store as typeof store), databaseTime: read } }
    }
    /** `ms` passed, as the database's clock tells it. */
    const pausedFor = (ms: number, after = () => {}) =>
        claiming(after, async () => new Date((await store.databaseTime()).getTime() + ms))
    const released = { status: 'queued', dispatchUncertain: false, callbackTokenHash: null }
    const retried = (code: string) => ['dispatch_result', { retry: true, code }]

    it('sends nothing once the claim is older than a job’s time, and sends it later', async () => {
        const runId = await queuedFor(provider)

        await deliver(pausedFor(JOB_TIMEOUT_MS))

        expect(sends(provider)).toBe(0)
        expect(await run(runId)).toMatchObject(released)
        expect(await eventsOf(runId)).toContainEqual(retried('timeout'))
        forgetRetryDeadline()
        redeliver()
        await deliver()
        expect(sends(provider)).toBe(1)
    })

    it('sends nothing of a run cancelled by hand while it stood still', async () => {
        const runId = await queuedFor(provider)
        const cancel = () =>
            exec(
                "UPDATE run SET status = 'cancelled', dispatch_uncertain = 0, version = version + 1 WHERE id = ?",
                runId
            )

        await deliver(pausedFor(IN_FLIGHT_GRACE_MS, cancel))

        expect(sends(provider)).toBe(0)
        expect(await run(runId)).toMatchObject({ status: 'cancelled' })
        expect(await job()).toMatchObject({ status: 'succeeded' })
    })

    it('still sends where the job has time left', async () => {
        await queuedFor(provider)

        await deliver(pausedFor(JOB_TIMEOUT_MS - 10_000))

        expect(sends(provider)).toBe(1)
    })

    it('sends nothing where the database does not say how long it has been', async () => {
        const runId = await queuedFor(provider)
        let failed = false

        await deliver(
            claiming(
                () => {},
                async () => {
                    if (failed) return store.databaseTime()
                    failed = true
                    throw new Error('database is down')
                }
            )
        )

        expect(sends(provider)).toBe(0)
        expect(await run(runId)).toMatchObject(released)
        expect(await eventsOf(runId)).toContainEqual(retried('unavailable'))
    })

    it('sends nothing where Grant began to stop while that was read', async () => {
        const runId = await queuedFor(provider)
        const stop = new AbortController()
        const handler = handlerWith(
            claiming(
                () => {},
                async () => {
                    stop.abort(new DOMException('Stopping.', 'AbortError'))
                    return store.databaseTime()
                }
            )
        )

        await expect(handler(await job(), { signal: stop.signal })).rejects.toBeInstanceOf(DeferJob)

        expect(sends(provider)).toBe(0)
        expect(await run(runId)).toMatchObject(released)
        expect(await eventsOf(runId)).toContainEqual([
            'dispatch_result',
            { retry: true, code: 'cancelled', stopped: true }
        ])
    })
})

describe('a connector that quotes a credential', () => {
    const quotes: [string, (request: DispatchRequest, ctx: ConnectorContext) => Promise<string>][] = [
        ['a secret it read', (_request, ctx) => ctx.secrets.get('API_TOKEN')],
        ['the run token', async ({ grantContext }) => grantContext?.token as string],
        ['grant_context', async ({ grantContext }) => JSON.stringify(grantContext)],
        [
            'grant_context as a header',
            async ({ grantContext }) => base64UrlEncode(JSON.stringify(grantContext))
        ]
    ]
    /** Nothing kept or said holds the secret, the token or the grant_context. */
    const expectNothingQuoted = () => {
        const kept = everythingKept()
        // More than one only if a claim was lost to the turn of a minute.
        expect(issued.length).toBeGreaterThan(0)
        expect(kept).not.toContain(SECRET)
        for (const token of issued) expect(kept).not.toContain(token)
        expect(kept).not.toContain('callbackUrl')
        expect(kept).not.toContain(base64UrlEncode('{"v":1,"runId"').slice(0, 16))
    }

    it.each(quotes)('keeps nothing of an error that holds %s', async (_case, quote) => {
        const runId = await queuedFor('http')

        await deliver(
            saying(async (request, ctx) => {
                const quoted = await quote(request, ctx)
                ctx.log.warn(`the target echoed ${quoted}`, { echoed: quoted })
                throw new ConnectorError('invalid_request', `The target said ${quoted}.`, {
                    retryable: false,
                    sentToProvider: 'yes',
                    providerStatus: 400,
                    hint: `It also said ${quoted}.`
                })
            })
        )

        expect((await run(runId)).result?.error).toEqual({
            code: 'invalid_request',
            message: 'The provider call failed, and what was said of it is withheld: it quoted a credential.',
            providerStatus: 400,
            hint: expect.stringContaining('before you request the run again'),
            words: { id: 'failure.withheld' }
        })
        expect(logs.map((line) => line.message)).toContain(
            'A connector log line is withheld: it may quote a credential.'
        )
        expectNothingQuoted()
    })

    it('keeps the message of an error whose hint holds one, under a fixed hint', async () => {
        const runId = await queuedFor('http')

        await deliver(
            saying(async (_request, ctx) => {
                throw new ConnectorError('invalid_request', 'The target refused the request.', {
                    retryable: false,
                    sentToProvider: 'yes',
                    providerStatus: 400,
                    hint: `It echoed ${await ctx.secrets.get('API_TOKEN')}.`
                })
            })
        )

        expect((await run(runId)).result?.error).toMatchObject({
            message: 'The target refused the request.',
            hint: expect.stringContaining('before you request the run again')
        })
        expectNothingQuoted()
    })

    it('keeps nothing of what only looks like a connector’s failure', async () => {
        const runId = await queuedFor('http')

        await deliver(
            saying(async (request) => {
                const token = request.grantContext?.token
                throw { code: token, message: token, options: { retryable: false, sentToProvider: 'no' } }
            })
        )

        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })
        expectNothingQuoted()
    })

    it('says which run a connector’s log line is about', async () => {
        const runId = await queuedFor('http')

        await deliver(
            saying(async (_request, ctx) => {
                ctx.log.info('the target is slow', { host: 'deploy.acme.example' })
                return { externalRef: { id: 'build-8' } }
            })
        )

        expect(logs).toContainEqual({
            message: 'the target is slow',
            fields: { host: 'deploy.acme.example', runId }
        })
    })

    it('keeps nothing of a code that holds one, when it is to be asked again', async () => {
        const runId = await queuedFor('http')

        await deliver(
            saying(async ({ grantContext }) => {
                throw new ConnectorError(grantContext?.token as never, 'no', {
                    retryable: true,
                    sentToProvider: 'no'
                })
            })
        )

        expect(await eventsOf(runId)).toContainEqual(['dispatch_result', { retry: true, code: 'unknown' }])
        expectNothingQuoted()
    })

    it('keeps nothing of a failure that is not a connector’s', async () => {
        const runId = await queuedFor('http')

        await deliver(
            saying(async (request, ctx) => {
                throw new Error(`${await ctx.secrets.get('API_TOKEN')} ${request.grantContext?.token}`)
            })
        )

        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })
        expectNothingQuoted()
    })

    it('keeps an accepted run known, without the reference and state that hold one', async () => {
        const runId = await queuedFor('http')

        await deliver(
            saying(async (request, ctx) => ({
                externalRef: { id: await ctx.secrets.get('API_TOKEN') },
                state: { echoed: [request.grantContext?.token] }
            }))
        )

        // Never "looked for": a connector that cannot look would end it as not started.
        expect(await run(runId)).toMatchObject({
            status: 'running',
            dispatchUncertain: false,
            externalRef: { id: runId },
            executorState: { echoed: [] }
        })
        expect(logs).toContainEqual({
            message:
                'part of what the provider answered is not kept: it may quote a credential, or cannot be stored',
            fields: { runId, withheld: ['externalRef.id', 'state'] }
        })
        expectNothingQuoted()
    })

    /** A run of the real HTTP connector whose basic auth user name is part of the target's host name. */
    const namedRun = async () => {
        const auth = { type: 'basic', username: '{{ secrets.API_USER }}', secret: '{{ secrets.API_TOKEN }}' }
        const runRef = { pointer: '/id', urlPointer: '/url' }
        const http = actionFor('http', await connect('http'))
        const executor = { ...http.executor, config: { path: '/deploy', auth, runRef } }
        return queuedRun({ ...http, executor })
    }

    it('keeps the address of a run, though a user name is part of its host', async () => {
        const runId = await namedRun()
        target.answer = () => Response.json({ id: 'build-7', url: `${HTTP_URL}/b/7` }, { status: 202 })

        await deliver()

        expect((await run(runId)).externalRef).toEqual({ id: 'build-7', url: `${HTTP_URL}/b/7` })
    })

    it('says how a call failed, though a user name is part of the host', async () => {
        const runId = await namedRun()
        target.answer = () => new Response(null, { status: 404 })

        await deliver()

        expect((await run(runId)).result?.error).toMatchObject({
            message: 'deploy.acme.example answered HTTP 404.'
        })
    })

    it('records an accepted run whose connector logs something that holds itself', async () => {
        const runId = await queuedFor('http')

        await deliver(
            saying(async (_request, ctx) => {
                const client: Record<string, unknown> = {}
                client.self = client
                ctx.log.info('sending', client)
                return { externalRef: { id: 'build-7' } }
            })
        )

        expect(await run(runId)).toMatchObject({ status: 'running', externalRef: { id: 'build-7' } })
    })

    it('keeps a reference and a state that hold none', async () => {
        const runId = await queuedFor('http')

        await deliver(saying(async () => ({ externalRef: { id: 'build-7' }, state: { ok: true } })))

        expect(await run(runId)).toMatchObject({
            status: 'running',
            externalRef: { id: 'build-7' },
            executorState: { ok: true }
        })
    })

    it('says only the class of a store failure that quotes one', async () => {
        await queuedFor('http')

        await deliver(
            writing(async (change, real) => {
                if (isClaim(change)) return real()
                throw new Error(`cannot write ${issued.at(-1)} ${SECRET}`)
            })
        )

        expect(logs).toContainEqual(expect.objectContaining({ message: 'a run.dispatch job failed' }))
        expectNothingQuoted()
    })
})

describe('a run whose request may have reached the provider is never ended as not sent', () => {
    const uncertain = { status: 'queued', dispatchUncertain: true }
    const running = { status: 'running', dispatchUncertain: false, externalRef: { id: 'build-7' } }
    const accepting = (more: object = {}) => saying(async () => ({ externalRef: { id: 'build-7' }, ...more }))

    it('when GitHub’s answer is cut off', async () => {
        const runId = await queuedFor('github')
        const cut = new ReadableStream({ start: (body) => body.error(new Error('cut off')) })
        beforeGitHub.act = () => new Response(cut, { status: 200 })

        await deliver()

        expect(sends('github')).toBe(1)
        expect(await run(runId)).toMatchObject(uncertain)
    })

    it.each([
        ['was not written', false],
        ['was written and only its answer lost', true]
    ])('when the first write of it %s', async (_case, written) => {
        const runId = await queuedFor('http')
        let failed = false

        await deliver({
            ...accepting(),
            ...writing(async (change, real) => {
                if (change.to !== 'running' || failed) return real()
                failed = true
                if (written) await real()
                throw died()
            })
        })

        expect(await run(runId)).toMatchObject(running)
        // Queued, the attempt, and running once: the second write of it found nothing left to do.
        const types = (await eventsOf(runId)).map(([type]) => type)
        expect(types).toEqual(['status_changed', 'dispatch_attempt', 'status_changed'])
    })

    it('and its reference is logged when it cannot be written at all', async () => {
        const runId = await queuedFor('http')

        await deliver({
            ...accepting(),
            ...writing(async (change, real) => {
                if (change.to === 'running') throw died()
                return real()
            })
        })

        expect(await run(runId)).toMatchObject(uncertain)
        expect(logs).toContainEqual({
            message: expect.stringContaining('could not be recorded'),
            fields: expect.objectContaining({ runId, externalRef: { id: 'build-7' } })
        })
    })

    it('when its answer holds what no store takes', async () => {
        const runId = await queuedFor('http')

        await deliver(accepting({ state: { big: 7n, nul: 'a\u0000', ok: true } }))

        expect(await run(runId)).toMatchObject({ ...running, executorState: { ok: true } })
    })

    it('when what is withheld of it cannot be logged', async () => {
        const runId = await queuedFor('http')
        const closed = () => {
            throw new Error('the log is closed')
        }

        const echoing = saying(async (_request, ctx) => ({
            externalRef: { id: 'build-7' },
            state: { echo: await ctx.secrets.get('API_TOKEN') }
        }))

        await deliver({ ...echoing, log: { warn: closed, error: closed } })

        expect(await run(runId)).toMatchObject(running)
    })
})

describe('a write that records what a send led to, when the database drops it', () => {
    const accepting = saying(async () => ({ externalRef: { id: 'build-7' } }))
    const answering = (status: number) => () => new Response(null, { status })
    const unreached = saying(async () => {
        throw new ConnectorError('unavailable', 'The target could not be reached.', {
            retryable: true,
            sentToProvider: 'no'
        })
    })
    /** The first write that says nothing was started fails: not written, or written and not answered. */
    const droppedOnce = (written: boolean, meanwhile: () => void = () => {}) => {
        let dropped = false
        return writing(async (change, real) => {
            if (change.patch?.dispatchUncertain !== false || dropped) return real()
            dropped = true
            if (written) await real()
            meanwhile()
            throw died()
        })
    }
    const answers: [string, boolean][] = [
        ['not written', false],
        ['written and not answered', true]
    ]

    it('is written once a database that was away for seconds is back', async () => {
        const runId = await queuedFor('http')
        const back = queueClock.now().getTime() + 8_000

        await deliver({
            ...accepting,
            ...writing(async (change, real) => {
                if (change.to === 'running' && queueClock.now().getTime() < back) throw died()
                return real()
            })
        })

        expect(await run(runId)).toMatchObject({ status: 'running', externalRef: { id: 'build-7' } })
    })

    it('keeps that a run was accepted without being named, once the database is back', async () => {
        const runId = await queuedFor('http')
        const back = queueClock.now().getTime() + 8_000

        await deliver({
            ...saying(async () => ({ needsCorrelation: true })),
            ...writing(async (change, real) => {
                const accepted = change.patch?.executorState?.dispatchAccepted
                if (accepted && queueClock.now().getTime() < back) throw died()
                return real()
            })
        })

        expect(await run(runId)).toMatchObject({
            status: 'queued',
            dispatchUncertain: true,
            executorState: { dispatchAccepted: true }
        })
    })

    it.each(answers)('keeps a released claim released, the first try being %s', async (_case, written) => {
        const runId = await queuedFor('http')

        await deliver({ ...unreached, ...droppedOnce(written) })

        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: false })
        expect((await eventsOf(runId)).filter(([type]) => type === 'dispatch_result')).toHaveLength(1)
        expect(await job()).toMatchObject({ status: 'pending', attempts: 0 })
    })

    it.each(answers)('keeps a refusal a refusal, the first try being %s', async (_case, written) => {
        const runId = await queuedFor('http')
        target.answer = answering(404)

        await deliver(droppedOnce(written))

        expect(await run(runId)).toMatchObject({
            status: 'dispatch_failed',
            result: { error: { code: 'not_found' } }
        })
        const types = (await eventsOf(runId)).map(([type]) => type)
        expect(types).toEqual(['status_changed', 'dispatch_attempt', 'status_changed'])
    })

    it('reads an unanswered claim back once a database that was away is back', async () => {
        const runId = await queuedFor('http')
        const back = queueClock.now().getTime() + 8_000
        let down = false
        const away = () => down && queueClock.now().getTime() < back
        const claiming = writing(async (change, real) => {
            if (away()) throw died()
            const written = await real()
            if (!isClaim(change)) return written
            down = true
            throw died()
        })
        const getRunDetail = async (id: string) => {
            if (away()) throw died()
            return store.getRunDetail(id)
        }

        await deliver({ ...claiming, store: { ...(claiming.store as typeof store), getRunDetail } })

        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: false })
        expect(sends('http')).toBe(0)
    })

    it('leaves a run that was written since the claim as it is', async () => {
        const runId = await queuedFor('http')
        const meanwhile = () => exec('UPDATE run SET version = version + 1')

        await deliver({ ...unreached, ...droppedOnce(false, meanwhile) })

        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })
    })

    it.each([
        ['gives up at once when Grant is stopping', 'AbortError', 3],
        ['goes on when only the job’s time has run out', 'TimeoutError', 14]
    ])('%s', async (_case, name, expected) => {
        const runId = await queuedFor('http')
        const stop = new AbortController()
        let tries = 0
        const handler = handlerWith({
            ...accepting,
            store: {
                ...store,
                transition: async (change) => {
                    if (change.to !== 'running') return store.transition(change)
                    tries++
                    throw died()
                }
            },
            pause: (ms) => {
                stop.abort(new DOMException('Stop.', name))
                later(ms)
                // A wait that nothing but the stop ends.
                return name === 'AbortError' ? new Promise(() => {}) : Promise.resolve()
            }
        })

        await expect(handler(await job(), { signal: stop.signal })).rejects.toBeDefined()

        expect(tries).toBe(expected)
        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })
    })
})
