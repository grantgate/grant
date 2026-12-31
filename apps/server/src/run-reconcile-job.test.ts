// SPDX-License-Identifier: Apache-2.0
// The run.reconcile job against a real SQLite store: runs sent by the run.dispatch job to the fake GitHub,
// queued for a look by the scan, and looked at through the job runner.

import { github as githubModule } from '@grantgate/connector-github'
import {
    ConnectorError,
    type ConnectorModule,
    type Executor,
    type ExternalRef
} from '@grantgate/connector-sdk'
import { authenticateRunToken, finishRunByCallback } from '@grantgate/core'
import { LOCK_SECONDS, runJobKey } from '@grantgate/db'
import { untold } from '@grantgate/words/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createJobRunner } from './jobs.ts'
import { projectSecretVault } from './project-secret-vault.ts'
import {
    answer,
    appFor,
    clock,
    exec,
    ids,
    orgId,
    post,
    projectId,
    publish,
    requester,
    setUp,
    start,
    store,
    tearDown
} from './run-decision.fixtures.ts'
import {
    actionFor,
    connect,
    deliver,
    eventsOf,
    everythingKept,
    github,
    issued,
    later,
    log,
    logs,
    PROVIDERS,
    type Provider,
    projectVault,
    queueClock,
    queuedFor,
    queuedRun,
    received,
    run,
    runtime,
    sends,
    startProviders,
    target,
    tokens
} from './run-dispatch-job.fixtures.ts'
import { readResultMode } from './run-dispatch-snapshot.ts'
import { type RunReconcileJobOptions, runReconcileHandler } from './run-reconcile-job.ts'
import { runReconcileScan } from './run-reconcile-scan.ts'

beforeEach(async () => {
    await setUp()
    await startProviders()
})
afterEach(tearDown)

const LONG_AGO = '2000-01-01T00:00:00.000Z'
/** The database's clock cannot be moved, so what is compared with it is. */
const makeDue = () => exec(`UPDATE run SET next_reconcile_at = '${LONG_AGO}'`)
const pastTimeLimit = () => exec(`UPDATE run SET timeout_at = '${LONG_AGO}'`)
/** The time limit as passed by this much, such as `-30 seconds`. */
const limitPassed = (by: string) =>
    exec(`UPDATE run SET timeout_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '${by}')`)
/** Sent long enough ago for the window to have closed, and recently enough for a search to cover its run. */
const windowClosed = () =>
    exec(`UPDATE run SET executor_state =
        json_set(executor_state, '$.dispatchedAt', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-3 minutes'))`)

const handler = (options: Partial<RunReconcileJobOptions> = {}) =>
    runReconcileHandler({ store, runtime, clock: queueClock, log, ...options })

const reconcileJobs = async () => (await store.listJobs()).filter(({ type }) => type === 'run.reconcile')

/** A scan, then one delivery of what it queued. */
async function reconcile(options: Partial<RunReconcileJobOptions> = {}) {
    await runReconcileScan({ store, ids }).run(queueClock.now())
    const runner = createJobRunner({
        store,
        handlers: { 'run.reconcile': handler(options) },
        worker: ids.next(),
        concurrency: 1,
        pollMs: 1,
        clock: queueClock,
        log,
        random: () => 0
    })
    const claimed = await runner.poll()
    await runner.idle()
    return claimed
}

/** The looks a run past its time limit is given, with its provider broken for each. */
async function atLimit(runId: string, broken: () => void = () => {}) {
    for (let look = 0; look < 3 && (await run(runId)).status !== 'timed_out'; look++) {
        broken()
        exec(`UPDATE job SET run_at = '${LONG_AGO}' WHERE type = 'run.reconcile' AND status = 'pending'`)
        await reconcile()
    }
}

/** A run the dispatch job has sent, and the reconciler is now due to look at. */
async function sent(provider: Provider) {
    // With reruns allowed, only its lock can keep the action from being started again.
    const runId = await queuedFor(provider, { rerun: 'always' })
    await deliver()
    expect(await run(runId)).toMatchObject({ status: 'running' })
    makeDue()
    return runId
}

const conclude = (conclusion: 'success' | 'failure' | 'cancelled') =>
    github.updateRun(github.runs[0]?.id as number, { status: 'completed', conclusion })

const STATUS_REQUEST = /\/actions\/runs\/\d+$/
const SEARCH_REQUEST = /\/workflows\/[^/]+\/runs\?/

/** The runtime with something that happens before each request for a run's status, or for another. */
const before = (
    act: () => void | Promise<void>,
    asked = STATUS_REQUEST
): Partial<RunReconcileJobOptions> => ({
    runtime: {
        ...runtime,
        http: async (input, init) => {
            if (asked.test(String(input))) await act()
            return runtime.http(input, init)
        }
    }
})

/** A person cancels the run, on their word that it may still be working. */
function cancelByHand(runId: string) {
    const app = appFor(
        { runDecisions: { store, clock, ids, log: { error: () => {} } } },
        // Callbacks check a run token on /runs/:id/*, which must not answer for the cancel route.
        { runs: {} as never }
    )
    return answer(post(app, requester, `/${runId}/cancel`, { confirmMayStillBeRunning: true }))
}

const mismatches = async (runId: string) =>
    (await store.listRunEvents(runId))
        .filter(({ payload }) => payload.code === 'CALLBACK_MISMATCH')
        .map(({ payload }) => payload)

/** The log lines that say a workflow and its provider differ. */
const warned = () => logs.filter(({ fields }) => 'reported' in fields).map(({ fields }) => fields)

/** The action's lock is held only while its run is active. */
const startsAgain = async (http = 201) => expect(await answer(start())).toMatchObject({ http })

const callbackPorts = () => ({
    results: store,
    resultMode: ({ orgId, id }: { orgId: string; id: string }) => readResultMode(store, { orgId }, id),
    tokens,
    clock: { now: () => store.databaseTime() },
    onResultIssue: () => undefined
})

async function report(runId: string, status: 'succeeded' | 'failed') {
    const ports = callbackPorts()
    const authenticated = await authenticateRunToken(ports, runId, issued[0] as string)
    if (!authenticated.ok) return authenticated
    return finishRunByCallback(ports, authenticated.run, { status })
}

describe('a running run on GitHub', () => {
    it.each([
        ['success', 'succeeded'],
        ['failure', 'failed'],
        ['cancelled', 'cancelled']
    ] as const)('takes a %s from the provider and lets go of its lock', async (conclusion, status) => {
        const runId = await sent('github')
        await startsAgain(409)
        conclude(conclusion)

        expect(await reconcile()).toBe(1)

        expect(await run(runId)).toMatchObject({
            status,
            nextReconcileAt: null,
            result: { conclusion: status, providerStatus: `completed/${conclusion}` }
        })
        expect(await reconcileJobs()).toMatchObject([{ status: 'succeeded' }])
        expect((await eventsOf(runId)).at(-1)?.[0]).toBe('status_changed')
        await startsAgain()
    })

    it('ends when GitHub says it did, not when Grant noticed', async () => {
        const runId = await sent('github')
        conclude('success')
        const { startedAt } = await run(runId)
        // GitHub's answer, with the finish put back to the moment the run started.
        const http: typeof runtime.http = async (input, init) => {
            const response = await runtime.http(input, init)
            if (!STATUS_REQUEST.test(String(input))) return response
            const read = (await response.json()) as object
            return Response.json({ ...read, updated_at: startedAt?.toISOString() })
        }

        await reconcile({ runtime: { ...runtime, http } })

        expect(await run(runId)).toMatchObject({ status: 'succeeded', finishedAt: startedAt })
    })

    it('is looked at again later while GitHub still runs it', async () => {
        const runId = await sent('github')

        await reconcile()

        const looked = await run(runId)
        expect(looked).toMatchObject({ status: 'running', result: null })
        expect((looked.nextReconcileAt as Date).getTime()).toBeGreaterThan(Date.now())
        expect((await eventsOf(runId)).at(-1)).toEqual(['provider_update', { providerStatus: 'queued' }])
        // Not due: the scan queues nothing more.
        expect(await reconcile()).toBe(0)
    })

    it.each([
        // The connector's own sentences have no id: what Grant says around them does.
        ['GitHub is down', () => github.failNext('run', { status: 503 }), 'unavailable', undefined],
        [
            'the credential is refused',
            () => github.failNext('run', { status: 401 }),
            'auth_failed',
            undefined
        ],
        [
            'the connection is turned off',
            () => exec("UPDATE connection SET status = 'disabled'"),
            'turned off',
            'failure.connection_disabled'
        ],
        [
            'the connection is gone',
            () => exec('DELETE FROM connection'),
            'no longer exists',
            'failure.connection_gone'
        ],
        [
            'its settings cannot be read',
            () => exec("UPDATE config_revision SET document_hash = 'x'"),
            'settings',
            'failure.settings_unread'
        ]
    ])('keeps its time limit when %s', async (_name, broken, said, id) => {
        const runId = await sent('github')
        conclude('success')
        broken()

        await reconcile()

        expect(await run(runId)).toMatchObject({ status: 'running' })
        const [type, payload] = (await eventsOf(runId)).at(-1) ?? []
        expect(type).toBe('error')
        expect(JSON.stringify(payload)).toContain(said)
        expect((payload as { words?: { id: string } }).words?.id).toBe(id)

        makeDue()
        pastTimeLimit()
        await atLimit(runId, broken)
        expect(untold((await run(runId)).result?.error as never)).toEqual([])

        expect(await run(runId)).toMatchObject({
            status: 'timed_out',
            result: { error: { code: 'run_timed_out' } }
        })
        // Where to look is said once, whether the words are the SDK's own or the job's.
        const { hint } = (await run(runId)).result?.error ?? {}
        expect(hint?.match(/check (there|the run at the provider)/gi)).toHaveLength(1)
    })

    it('notes a report that comes after it was timed out, and stays timed out', async () => {
        const runId = await sent('github')
        pastTimeLimit()
        await reconcile()
        expect(await run(runId)).toMatchObject({ status: 'timed_out' })

        expect(await report(runId, 'succeeded')).toMatchObject({ ok: false, status: 409 })

        expect(await run(runId)).toMatchObject({ status: 'timed_out' })
        expect((await eventsOf(runId)).at(-1)?.[0]).toBe('callback_event')
        expect(await mismatches(runId)).toEqual([])
    })

    it('ends as GitHub says whatever was reported while it was asked, and says once that they differ', async () => {
        const runId = await sent('github')
        conclude('failure')

        await reconcile(before(async () => void (await report(runId, 'succeeded'))))

        expect(await run(runId)).toMatchObject({ status: 'failed', result: { conclusion: 'failed' } })
        expect(await mismatches(runId)).toEqual([
            { during: 'callback', code: 'CALLBACK_MISMATCH', reported: 'succeeded', provider: 'failed' }
        ])
        expect(warned()).toEqual([
            { code: 'CALLBACK_MISMATCH', runId, reported: 'succeeded', provider: 'failed' }
        ])
        // The same report again is noted, and the disagreement is not said twice.
        expect(await report(runId, 'succeeded')).toMatchObject({ ok: false, status: 409 })
        expect(await mismatches(runId)).toHaveLength(1)
        expect(await reconcile()).toBe(0)
    })

    it('says nothing of a report that GitHub then agrees with', async () => {
        const runId = await sent('github')
        conclude('success')

        await reconcile(before(async () => void (await report(runId, 'succeeded'))))

        expect(await run(runId)).toMatchObject({ status: 'succeeded' })
        expect([await mismatches(runId), warned()]).toEqual([[], []])
    })

    const lost = async () => {
        throw new Error('connection lost')
    }
    /** What a first delivery leaves when the run is ended and the comparison never happens. */
    it.each([
        ['comparing fails', () => reconcile({ store: { ...store, recordCallbackMismatch: lost } })],
        [
            'the reply to the write that ended it is lost',
            () =>
                reconcile({
                    store: {
                        ...store,
                        transition: async (...args: Parameters<typeof store.transition>) => {
                            await store.transition(...args)
                            return lost()
                        }
                    }
                })
        ],
        [
            'the process stops between the two writes',
            async () => {
                await runReconcileScan({ store, ids }).run(queueClock.now())
                const [job] = await store.claimJobs('stopped', 1, queueClock.now(), ['run.reconcile'])
                if (!job) throw new Error('no job was queued')
                const died = handler({ store: { ...store, listRunEvents: lost } })
                await expect(died(job, { signal: new AbortController().signal })).rejects.toThrow()
                // Nothing records how it went: the claim lapses, and another worker takes the job.
                later((LOCK_SECONDS + 1) * 1000)
            }
        ]
    ])('says that they differ on the next delivery when %s', async (_case, first) => {
        const runId = await sent('github')
        conclude('failure')
        await report(runId, 'succeeded')

        await first()

        expect(await run(runId)).toMatchObject({ status: 'failed' })
        expect(await mismatches(runId)).toEqual([])
        expect((await reconcileJobs()).map(({ status }) => status)).not.toContain('succeeded')
        exec(`UPDATE job SET run_at = '${LONG_AGO}' WHERE type = 'run.reconcile' AND status = 'pending'`)

        await reconcile()

        expect(await mismatches(runId)).toMatchObject([{ reported: 'succeeded', provider: 'failed' }])
        expect(warned()).toHaveLength(1)
        expect(await reconcileJobs()).toMatchObject([{ status: 'succeeded', attempts: 2 }])
    })

    it('waits out a rate limit at its time limit, and takes the success GitHub then reports', async () => {
        const runId = await sent('github')
        conclude('success')
        pastTimeLimit()
        github.failNext('run', { status: 429, headers: { 'retry-after': '600' } })

        await reconcile()

        expect(await run(runId)).toMatchObject({ status: 'running', result: null })
        const [job] = await reconcileJobs()
        const wait = (job?.runAt.getTime() ?? 0) - queueClock.now().getTime()
        expect(wait).toBeGreaterThan(590_000)
        expect(wait).toBeLessThanOrEqual(600_000)

        exec(`UPDATE job SET run_at = '${LONG_AGO}' WHERE type = 'run.reconcile'`)
        await reconcile()
        expect(await run(runId)).toMatchObject({ status: 'succeeded' })
    })

    it('cannot be cancelled by hand while its status is asked: it is known to have started', async () => {
        const runId = await sent('github')
        conclude('success')
        const cancelled: unknown[] = []

        await reconcile(before(async () => void cancelled.push(await cancelByHand(runId))))

        expect(cancelled).toMatchObject([{ http: 409, code: 'run.invalid_transition' }])
        expect(await run(runId)).toMatchObject({ status: 'succeeded' })
    })

    it('notes a report that comes after GitHub’s word, which stands', async () => {
        const runId = await sent('github')
        conclude('failure')
        await reconcile()

        expect(await report(runId, 'succeeded')).toMatchObject({ status: 409 })

        expect(await run(runId)).toMatchObject({ status: 'failed' })
        expect(await mismatches(runId)).toMatchObject([{ reported: 'succeeded', provider: 'failed' }])
    })

    it('is settled once when two workers hold the same job', async () => {
        const runId = await sent('github')
        conclude('success')
        await runReconcileScan({ store, ids }).run(queueClock.now())
        const [job] = await reconcileJobs()
        if (!job) throw new Error('nothing queued')
        let arrived = 0
        let open: () => void = () => undefined
        const both = new Promise<void>((resolve) => {
            open = resolve
        })
        const look = () =>
            handler(
                before(async () => {
                    if (++arrived === 2) open()
                    await both
                })
            )(job, { signal: new AbortController().signal })

        await Promise.all([look(), look()])

        expect(await run(runId)).toMatchObject({ status: 'succeeded' })
        expect((await eventsOf(runId)).filter(([, payload]) => payload.providerStatus)).toHaveLength(1)
    })

    /** One delivery whose signal is aborted with `reason` at the request for the status. */
    async function cutShort(reason: DOMException, when: 'before' | 'during') {
        await runReconcileScan({ store, ids }).run(queueClock.now())
        const [job] = await reconcileJobs()
        if (!job) throw new Error('nothing queued')
        const stop = new AbortController()
        let requests = 0
        const hooked = before(() => {
            requests++
            stop.abort(reason)
        })
        if (when === 'before') stop.abort(reason)
        await handler(hooked)(job, { signal: stop.signal })
        return requests
    }

    it.each(['before', 'during'] as const)(
        'records nothing of a look stopped %s the request',
        async (when) => {
            const runId = await sent('github')
            pastTimeLimit()
            const unchanged = await run(runId)

            const requests = await cutShort(new DOMException('The server is stopping.', 'AbortError'), when)

            expect(requests).toBe(when === 'before' ? 0 : 1)
            expect(await run(runId)).toEqual(unchanged)
        }
    )

    it('takes a provider that outlasts the job as one that could not be asked', async () => {
        const runId = await sent('github')
        pastTimeLimit()
        exec("UPDATE run SET executor_state = json_set(coalesce(executor_state, '{}'), '$.limitRetries', 2)")

        await cutShort(new DOMException('Out of time.', 'TimeoutError'), 'during')

        expect(await run(runId)).toMatchObject({
            status: 'timed_out',
            result: {
                error: {
                    message: expect.stringContaining('did not answer in time'),
                    words: {
                        message: [{ id: 'failure.status_unread_as' }, { id: 'failure.not_answered' }],
                        hint: [{ id: 'failure.check_run' }]
                    }
                }
            }
        })
    })

    it('keeps nothing of what a connector says that quotes a credential', async () => {
        const runId = await sent('github')
        let key = ''
        let answerWith: NonNullable<Executor['status']> = async () => ({
            status: 'running',
            providerStatus: ''
        })
        const say = (status: NonNullable<Executor['status']>) => {
            answerWith = status
        }
        const hostile: ConnectorModule = {
            ...githubModule,
            create: (ctx) => ({
                executors: {
                    'github.workflow_dispatch': {
                        dispatch: async () => ({}),
                        status: async (ref, state) => {
                            key = await ctx.secrets.get('PRIVATE_KEY')
                            ctx.log.warn(`asked with ${key}`, { key })
                            return answerWith(ref, state)
                        }
                    }
                }
            })
        }
        const modules = new Map([['github', hostile]])
        const quoting = () => key.split('\n')[1] as string

        say(async () => {
            throw new ConnectorError('unknown', `refused ${quoting()}`, {
                retryable: true,
                sentToProvider: 'yes',
                hint: quoting()
            })
        })
        await reconcile({ modules })
        makeDue()
        say(async () => ({
            status: 'succeeded',
            providerStatus: quoting(),
            note: quoting(),
            links: [{ label: quoting(), url: 'https://ci.test/logs' }]
        }))
        await reconcile({ modules })

        expect(await run(runId)).toMatchObject({
            status: 'succeeded',
            result: { conclusion: 'succeeded', providerStatus: 'withheld' }
        })
        expect(everythingKept()).not.toContain(quoting())
        expect(JSON.stringify(await eventsOf(runId))).toContain('quoted a credential')
    })

    it.each([
        ['was cancelled', "UPDATE run SET status = 'cancelled'"],
        ['now belongs to another organization', "UPDATE run SET org_id = 'another'"],
        ['was deleted', 'DELETE FROM run']
    ])('is left alone when it %s after it was queued', async (_name, change) => {
        await sent('github')
        await runReconcileScan({ store, ids }).run(queueClock.now())
        const [job] = await reconcileJobs()
        if (!job) throw new Error('nothing queued')
        exec(change)
        let requests = 0

        await handler(before(() => void requests++))(job, { signal: new AbortController().signal })

        expect(requests).toBe(0)
    })

    it('is looked at again when what it found could not be written', async () => {
        const runId = await sent('github')
        conclude('success')

        await reconcile({
            store: {
                ...store,
                transition: async () => {
                    throw new Error('no database')
                }
            }
        })

        expect(await run(runId)).toMatchObject({ status: 'running' })
        expect(await reconcileJobs()).toMatchObject([{ status: 'pending', attempts: 1 }])
        exec(`UPDATE job SET run_at = '${LONG_AGO}' WHERE type = 'run.reconcile'`)
        await reconcile()
        expect(await run(runId)).toMatchObject({ status: 'succeeded' })
    })

    it('says why it cannot ask without the connector, and lets a server that has it settle the run', async () => {
        const runId = await sent('github')
        conclude('success')

        await reconcile({ modules: new Map() })

        const waiting = await run(runId)
        expect(waiting).toMatchObject({ status: 'running', result: null })
        // The usual pace, not the time limit.
        expect(waiting.nextReconcileAt?.getTime()).toBeLessThan(waiting.timeoutAt?.getTime() as number)
        expect(JSON.stringify(await eventsOf(runId))).toContain(
            'This Grant cannot ask about a `github.workflow_dispatch` run'
        )
        expect(JSON.stringify(await eventsOf(runId))).toContain('"id":"failure.connector_missing"')

        makeDue()
        await reconcile()
        expect(await run(runId)).toMatchObject({ status: 'succeeded' })
    })

    it.each(['getRunAdmission', 'getConnection'] as const)(
        'takes its own failing %s for no verdict, until the time limit',
        async (read) => {
            const runId = await sent('github')
            const broken = {
                store: {
                    ...store,
                    [read]: async () => {
                        throw new Error('no database')
                    }
                }
            }

            await reconcile(broken)
            expect(await run(runId)).toMatchObject({ status: 'running' })
            expect((await eventsOf(runId)).map(([type]) => type)).not.toContain('error')

            // Only just past the limit: the failure may be a moment's, however often the job has failed.
            limitPassed('-30 seconds')
            exec(`UPDATE job SET attempts = 4, run_at = '${LONG_AGO}' WHERE type = 'run.reconcile'`)
            await reconcile(broken)
            expect(await run(runId)).toMatchObject({ status: 'running' })

            limitPassed('-3 minutes')
            await reconcile(broken)

            expect(await run(runId)).toMatchObject({
                status: 'timed_out',
                result: {
                    error: {
                        message: expect.stringContaining('Grant could not read what it needs'),
                        words: { message: [{}, { id: 'failure.reads_failed' }] }
                    }
                }
            })
        }
    )

    it('dies when it names no run', async () => {
        await sent('github')
        await runReconcileScan({ store, ids }).run(queueClock.now())
        exec("UPDATE job SET payload = '{}' WHERE type = 'run.reconcile'")

        await reconcile()

        expect(await reconcileJobs()).toMatchObject([
            { status: 'dead', lastError: { code: 'invalid_payload' } }
        ])
    })
})

describe('a running run of a kind with no status', () => {
    it('is only timed out, without a request', async () => {
        const runId = await sent('http')

        await reconcile()
        const waiting = await run(runId)
        expect(waiting.nextReconcileAt).toEqual(waiting.timeoutAt)

        pastTimeLimit()
        await reconcile()

        expect(await run(runId)).toMatchObject({ status: 'timed_out' })
        expect(received).toHaveLength(1)
        await startsAgain()
    })
})

describe('an uncertain dispatch', () => {
    /** Sent, with an answer that does not say whether GitHub took it. */
    async function lost({ accepted }: { accepted: boolean }, more: object = {}) {
        const runId = await queuedFor('github', more)
        github.failNext('dispatch', { status: 502, afterAccept: accepted })
        await deliver()
        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })
        makeDue()
        return runId
    }

    it('is found, even after the project has moved on', async () => {
        const runId = await lost({ accepted: true })
        await publish({ action: { guards: {}, ...actionFor('http', await connect('http')) } })

        await reconcile()

        expect(await run(runId)).toMatchObject({
            status: 'running',
            dispatchUncertain: false,
            externalRef: { id: String(github.runs[0]?.id) }
        })
        expect(sends('github')).toBe(1)
    })

    it('is looked for again in 15 seconds by the same job, then ends once a search finds nothing', async () => {
        const runId = await lost({ accepted: false })

        await reconcile()

        const [job] = await reconcileJobs()
        expect(job).toMatchObject({
            status: 'pending',
            attempts: 0,
            dedupeKey: runJobKey(runId, 'reconcile')
        })
        const wait = (job?.runAt.getTime() ?? 0) - queueClock.now().getTime()
        expect(wait).toBeGreaterThan(10_000)
        expect(wait).toBeLessThanOrEqual(15_000)

        windowClosed()
        exec(`UPDATE job SET run_at = '${LONG_AGO}' WHERE type = 'run.reconcile'`)
        await reconcile()

        expect(await run(runId)).toMatchObject({
            status: 'dispatch_failed',
            result: {
                error: { code: 'correlation_timeout', message: expect.stringContaining('found none') }
            }
        })
        await startsAgain()
    })

    it.each([
        ['GitHub refuses the lookup', () => github.failNext('runs', { status: 403 }), 'answered http 403'],
        ['GitHub is down', () => github.failNext('runs', { status: 503 }), 'answered http 503'],
        ['the connection is gone', () => exec('DELETE FROM connection'), 'no longer exists'],
        [
            'it kept no request',
            () => exec("DELETE FROM run_event WHERE type = 'dispatch_attempt'"),
            'did not keep'
        ]
    ])('keeps its lock past the window when %s', async (_name, broken, said) => {
        const runId = await lost({ accepted: true })
        broken()
        windowClosed()

        await reconcile()

        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true, result: null })
        const [job] = await reconcileJobs()
        const wait = (job?.runAt.getTime() ?? 0) - queueClock.now().getTime()
        // The first step where it may pass, else the longest at once.
        const step = said.endsWith('503') ? 30_000 : 300_000
        expect(wait).toBeGreaterThan(step - 10_000)
        expect(wait).toBeLessThanOrEqual(step)

        pastTimeLimit()
        await atLimit(runId, broken)

        const ended = await run(runId)
        expect(ended).toMatchObject({ status: 'timed_out', result: { error: { code: 'run_timed_out' } } })
        expect(ended.result?.error?.message).toContain('does not know whether this run was started')
        expect(ended.result?.error?.message.toLowerCase()).toContain(said)
        expect(untold(ended.result?.error as never)).toEqual([])
    })

    it('keeps looking without the connector, and is found by a server that has it', async () => {
        const runId = await lost({ accepted: true })
        windowClosed()

        await reconcile({ modules: new Map() })

        const waiting = await run(runId)
        expect(waiting).toMatchObject({ status: 'queued', dispatchUncertain: true })
        expect(waiting.executorState).toMatchObject({
            correlationError: { message: expect.stringContaining('This Grant cannot ask about') }
        })
        const [job] = await reconcileJobs()
        const wait = (job?.runAt.getTime() ?? 0) - queueClock.now().getTime()
        expect(wait).toBeLessThanOrEqual(300_000)

        exec(`UPDATE job SET run_at = '${LONG_AGO}' WHERE type = 'run.reconcile'`)
        await reconcile()
        expect(await run(runId)).toMatchObject({ status: 'running' })
    })

    /** GitHub, but for what a search says it found: something made of the key the connector signs with. */
    const finding = (found: (secret: string) => ExternalRef) => {
        let secret = ''
        const module: ConnectorModule = {
            ...githubModule,
            create: (ctx) => ({
                executors: {
                    'github.workflow_dispatch': {
                        dispatch: async () => ({}),
                        correlate: async () => {
                            secret = (await ctx.secrets.get('PRIVATE_KEY')).split('\n')[1] as string
                            return found(secret)
                        }
                    }
                }
            })
        }
        return { options: { modules: new Map([['github', module]]) }, secret: () => secret }
    }

    it('keeps the id of a found run whose address quotes a credential', async () => {
        const runId = await lost({ accepted: true })
        const found = finding((secret) => ({ id: '9001', url: `https://ci.test/${secret}` }))

        await reconcile(found.options)

        expect(await run(runId)).toMatchObject({ status: 'running', externalRef: { id: '9001' } })
        expect((await run(runId)).externalRef).not.toHaveProperty('url')
        expect(everythingKept()).not.toContain(found.secret())
    })

    it('does not take a run whose id quotes a credential, nor take it for none', async () => {
        const runId = await lost({ accepted: true })
        const found = finding((secret) => ({ id: secret }))
        windowClosed()

        await reconcile(found.options)

        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })
        expect((await run(runId)).executorState).toMatchObject({
            correlationError: {
                message: expect.stringContaining('is not kept'),
                words: { id: 'failure.unkept_reference' }
            }
        })
        expect(everythingKept()).not.toContain(found.secret())
    })

    it('waits for a rate limit, though never so long that its time limit goes unseen', async () => {
        await lost({ accepted: true })
        github.failNext('runs', { status: 429, headers: { 'retry-after': '600' } })

        await reconcile()

        const [job] = await reconcileJobs()
        const wait = (job?.runAt.getTime() ?? 0) - queueClock.now().getTime()
        expect(wait).toBeGreaterThan(50_000)
        expect(wait).toBeLessThanOrEqual(60_000)
    })

    it('keeps its 15 seconds when the wait a connector asks for is not a number', async () => {
        await lost({ accepted: true })
        const vague: ConnectorModule = {
            ...githubModule,
            create: () => ({
                executors: {
                    'github.workflow_dispatch': {
                        dispatch: async () => ({}),
                        correlate: async () => {
                            throw new ConnectorError('rate_limited', 'slow down', {
                                retryable: true,
                                sentToProvider: 'no',
                                retryAfterMs: Number.NaN
                            })
                        }
                    }
                }
            })
        }

        await reconcile({ modules: new Map([['github', vague]]) })

        const [job] = await reconcileJobs()
        const wait = (job?.runAt.getTime() ?? 0) - queueClock.now().getTime()
        expect(wait).toBeGreaterThan(10_000)
        expect(wait).toBeLessThanOrEqual(15_000)
    })

    /** Sent over HTTP, which has no way to look, with an answer that does not say whether it was taken. */
    async function unheard() {
        const runId = await queuedFor('http', { rerun: 'always' })
        target.answer = () => new Response(null, { status: 502 })
        await deliver()
        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })
        makeDue()
        windowClosed()
        return runId
    }

    it('over HTTP keeps its lock until its time limit, then says that nothing is known', async () => {
        const runId = await unheard()

        await reconcile()

        const waiting = await run(runId)
        expect(waiting).toMatchObject({ status: 'queued', dispatchUncertain: true, result: null })
        // Nothing to search for, so the next look is its time limit's.
        expect(waiting.nextReconcileAt).toEqual(waiting.timeoutAt)
        const [job] = await reconcileJobs()
        const wait = (job?.runAt.getTime() ?? 0) - queueClock.now().getTime()
        expect(wait).toBeGreaterThan(60 * 60_000)
        await startsAgain(409)

        pastTimeLimit()
        exec(`UPDATE job SET run_at = '${LONG_AGO}' WHERE type = 'run.reconcile'`)
        await reconcile()

        const ended = await run(runId)
        expect(ended.status).toBe('timed_out')
        expect(ended.result?.error?.message).toBe(
            'Grant does not know whether this run was started, and its time limit has passed. Its executor has no way to look for it.'
        )
        expect(received).toHaveLength(1)
        await startsAgain()
    })

    it.each([
        ['while it still holds its lock', () => {}],
        ['after it was timed out', pastTimeLimit]
    ])('takes a result reported late, %s', async (_name, wait) => {
        const runId = await unheard()
        wait()
        await reconcile()

        expect(await report(runId, 'succeeded')).toMatchObject({ ok: true })

        expect(await run(runId)).toMatchObject({ status: 'succeeded', dispatchUncertain: false })
        await startsAgain()
    })

    it('is timed out when its time limit passes first', async () => {
        const runId = await lost({ accepted: true })
        pastTimeLimit()

        await reconcile()

        // Searched for first: the run GitHub has is on record, with no status that ends it.
        expect(await run(runId)).toMatchObject({
            status: 'timed_out',
            dispatchUncertain: false,
            externalRef: { id: String(github.runs[0]?.id) }
        })
        await startsAgain()
    })

    it.each([
        ['what GitHub says of it', 'provider_status', 'failed'],
        ['having started, under fire_and_forget', 'fire_and_forget', 'succeeded']
    ] as const)('found at its time limit is settled by %s', async (_name, mode, status) => {
        const runId = await lost({ accepted: true }, { result: { mode }, rerun: 'always' })
        conclude('failure')
        pastTimeLimit()

        await reconcile()

        expect(await run(runId)).toMatchObject({ status, externalRef: { id: String(github.runs[0]?.id) } })
        await startsAgain()
    })

    it.each([
        ['finds the run', true, false],
        ['finds none', false, false],
        ['finds the run at its time limit', true, true],
        ['finds none at its time limit', false, true]
    ])(
        'stays cancelled by hand, its lock free, after a search that %s',
        async (_name, accepted, atItsLimit) => {
            const runId = await lost({ accepted }, { rerun: 'always' })
            windowClosed()
            if (atItsLimit) pastTimeLimit()
            const cancelled: unknown[] = []

            await reconcile(
                before(async () => void cancelled.push(await cancelByHand(runId)), SEARCH_REQUEST)
            )

            expect(cancelled).toMatchObject([{ http: 200 }])
            expect(await run(runId)).toMatchObject({
                status: 'cancelled',
                dispatchUncertain: false,
                nextReconcileAt: null,
                result: { error: { code: 'cancelled_unconfirmed' } },
                // Where it may still be working is worth knowing.
                externalRef: accepted ? { id: String(github.runs[0]?.id) } : null
            })
            await startsAgain()
        }
    )

    it('is looked at again when GitHub fails for a moment at its limit', async () => {
        const runId = await lost({ accepted: true })
        conclude('success')
        pastTimeLimit()
        github.failNext('runs', { status: 503 })

        await reconcile()

        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })
        const [job] = await reconcileJobs()
        const wait = (job?.runAt.getTime() ?? 0) - queueClock.now().getTime()
        expect(wait).toBeGreaterThan(25_000)
        expect(wait).toBeLessThanOrEqual(30_000)
        exec(`UPDATE job SET run_at = '${LONG_AGO}' WHERE type = 'run.reconcile'`)
        await reconcile()

        expect(await run(runId)).toMatchObject({ status: 'succeeded' })
    })

    it('says on the run that a search for a run without a marker cannot tell', async () => {
        const action = actionFor('github', await connect('github'))
        const config = { ...action.executor.config, includeGrantContext: false }
        const runId = await queuedRun({ ...action, executor: { ...action.executor, config } })
        github.failNext('dispatch', { status: 502 })
        await deliver()
        makeDue()
        windowClosed()

        await reconcile()

        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })
        pastTimeLimit()
        await atLimit(runId)
        expect((await run(runId)).result?.error?.message).toContain('carry no grant:<run id> marker')
    })
})

describe('a run of an executor with no provider to ask', () => {
    const checklist = () =>
        queuedRun({
            executor: { kind: 'manual.checklist', config: { items: [{ id: 'login', text: 'Log in' }] } }
        })

    it('waits for its time limit, then is told that nobody marked it done', async () => {
        const runId = await checklist()
        await deliver()
        const { timeoutAt } = await run(runId)
        makeDue()

        await reconcile()
        expect(await run(runId)).toMatchObject({ status: 'running', nextReconcileAt: timeoutAt })

        pastTimeLimit()
        await reconcile()

        expect(await run(runId)).toMatchObject({
            status: 'timed_out',
            executorState: { items: {} },
            result: {
                error: { message: 'Nobody marked this run as done within its time limit, so Grant ended it.' }
            }
        })
    })

    // Sending a checklist takes no claim, so it should never be left so: this is what is said if one is.
    it('left possibly sent, is told of no connection it could have lost', async () => {
        const runId = await checklist()
        const now = await store.databaseTime()
        const timeoutAt = new Date(now.getTime() + 3_600_000)
        const moved = { id: runId, from: ['queued' as const], to: 'queued' as const, now, events: [] }
        await store.transition({ ...moved, patch: { dispatchUncertain: true, startedAt: now, timeoutAt } })
        pastTimeLimit()

        await reconcile()

        expect((await run(runId)).result?.error?.message).toContain('has no way to look for it')
    })
})

describe('a queued run whose dispatch job was lost', () => {
    it('is given one again, and is sent once', async () => {
        const runId = await queuedRun(actionFor('github', await connect('github')))
        exec('DELETE FROM job')

        await reconcile()
        await deliver()
        await reconcile()

        expect(sends('github')).toBe(1)
        expect(await run(runId)).toMatchObject({ status: 'running' })
    })
})

describe('a send answered with a status that does not only say no', () => {
    async function answered(provider: Provider, status: number) {
        if (provider === 'github') github.failNext('dispatch', { status })
        else target.answer = () => new Response(null, { status })
        const runId = await queuedFor(provider, { rerun: 'always' })
        await deliver()
        return runId
    }
    const said = async (runId: string) =>
        (await eventsOf(runId)).filter(([type]) => type === 'error').map(([, payload]) => payload)

    describe.each(PROVIDERS)('by %s', (provider) => {
        it.each([408, 409, 425])(
            'keeps the run and its lock after a %i, and what was said of it',
            async (status) => {
                const runId = await answered(provider, status)

                expect(await run(runId)).toMatchObject({
                    status: 'queued',
                    dispatchUncertain: true,
                    result: null
                })
                await startsAgain(409)
                expect(await said(runId)).toEqual([
                    expect.objectContaining({
                        during: 'dispatch',
                        message: expect.stringContaining(`HTTP ${status}`),
                        providerStatus: status,
                        // Never that the settings were refused: whether anything started is what to see.
                        hint: expect.stringMatching(/before you (run the action|try) again/)
                    })
                ])
                expect(sends(provider)).toBe(1)
            }
        )

        // A server’s error and a redirect hold the run for as long, and are told of as well.
        it.each([502, 307])('says what a %i answered, and what frees the run', async (status) => {
            const runId = await answered(provider, status)

            expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })
            expect(await said(runId)).toEqual([
                expect.objectContaining({
                    during: 'dispatch',
                    providerStatus: status,
                    hint: expect.stringMatching(
                        /before you (run the action|try) again.*If nothing started, cancel this run\.$/
                    )
                })
            ])
        })

        it('ends a run a plain refusal answered, and lets go of its lock', async () => {
            const runId = await answered(provider, 422)

            expect(await run(runId)).toMatchObject({ status: 'dispatch_failed', dispatchUncertain: false })
            expect(await said(runId)).toEqual([])
            await startsAgain()
        })

        it('lets a person who has looked cancel it, which frees its lock', async () => {
            const runId = await answered(provider, 409)
            // Grant may still be sending for a minute after the claim.
            windowClosed()

            expect(await cancelByHand(runId)).toMatchObject({ http: 200 })

            await startsAgain()
        })
    })

    it('is over once a GitHub search finds that nothing started', async () => {
        const runId = await answered('github', 409)
        windowClosed()
        makeDue()

        await reconcile()

        expect(await run(runId)).toMatchObject({
            status: 'dispatch_failed',
            result: {
                error: { code: 'correlation_timeout', message: expect.stringContaining('(HTTP 409)') }
            }
        })
        expect((await run(runId)).result?.error?.hint).not.toContain('API URL')
        await startsAgain()
    })

    it('stays until its time limit where nothing can look, and then says what answered', async () => {
        const runId = await answered('http', 408)
        windowClosed()
        makeDue()

        await reconcile()
        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })
        await startsAgain(409)

        pastTimeLimit()
        makeDue()
        exec(`UPDATE job SET run_at = '${LONG_AGO}' WHERE type = 'run.reconcile' AND status = 'pending'`)
        await reconcile()

        const ended = await run(runId)
        expect(ended).toMatchObject({
            status: 'timed_out',
            result: { error: { code: 'run_timed_out', message: expect.stringContaining('(HTTP 408)') } }
        })
        expect(ended.result?.error?.hint).not.toContain('API URL')
        await startsAgain()
    })
})

describe('a run whose project keeps a value of its own', () => {
    it('is asked about with that value', async () => {
        const connectionId = await connect('github')
        const runId = await queuedRun(actionFor('github', connectionId, { rerun: 'always' }))

        await deliver()
        makeDue()

        const secretId = ids.next()
        const at = { orgId, projectId, connectionId, name: 'DEPLOY_KEY', secretId, version: 1 }
        const written = await store.writeProjectSecret(
            { orgId },
            {
                projectId,
                connectionId,
                connectionRowVersion: 1,
                secret: {
                    id: secretId,
                    name: 'DEPLOY_KEY',
                    version: 1,
                    ...projectSecretVault(projectVault).sealFor(at, 'the project’s own')
                },
                by: 'alice',
                now: new Date()
            }
        )
        let read: string | undefined
        const { connection, executors } = githubModule.manifest

        if (!connection || !executors) throw new Error('expected the GitHub connector')

        // As a connector whose connections keep project values: secrets of any name, sent to one address.
        const module: ConnectorModule = {
            manifest: {
                ...githubModule.manifest,
                connection: {
                    ...connection,
                    otherSecrets: { help: 'Any name.' },
                    fields: connection.fields.map((field) => ({ ...field, sendsSecrets: ['*'] }))
                },
                executors: executors.map((executor) => ({
                    ...executor,
                    mapping: { ...executor.mapping, secretsAllowed: 'headers_auth' }
                }))
            },
            create: (ctx) => ({
                executors: {
                    'github.workflow_dispatch': {
                        dispatch: async () => ({}),
                        status: async () => {
                            read = await ctx.secrets.get('DEPLOY_KEY')
                            return { status: 'running', providerStatus: 'in_progress' }
                        }
                    }
                }
            })
        }

        expect(written).toBe('written')
        await reconcile({ modules: new Map([['github', module]]) })

        expect(read).toBe('the project’s own')
        expect(await run(runId)).toMatchObject({ status: 'running' })
    })
})
