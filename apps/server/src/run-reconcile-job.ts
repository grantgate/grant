// SPDX-License-Identifier: Apache-2.0
// The `run.reconcile` job (09 §9): one look at one run, through reconcileRun. The run is bound to its executor
// by the settings it was admitted with and the connection as it is now. Where nothing can be asked (a
// connection gone or turned off, a connector this server lacks or cannot start), the run says why, and keeps
// its time limit.

import { EXECUTOR_CAPABILITIES, type RunStatus, resultModeOf } from '@grantgate/config-model'
import {
    ConnectorError,
    type ConnectorModule,
    type Executor,
    type StatusReport
} from '@grantgate/connector-sdk'
import {
    type Clock,
    endedByProvider,
    type OrgScope,
    type ProviderStatus,
    type ReconcileRunInput,
    type ReconcileTarget,
    type RunDetail,
    reconcileRun
} from '@grantgate/core'
import type { ConfigStore, ConnectionStore, GuardedCallbackResultStore, RunStore } from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import { type ConnectorRuntimeOptions, runContext } from './connector-runtime.ts'
import { MODULES } from './connectors.ts'
import { errorFields } from './error-text.ts'
import { DeferJob, type JobHandler, PermanentJobError } from './jobs.ts'
import { readResultMode, readRunDispatchSnapshot } from './run-dispatch-snapshot.ts'
import { failureOf, foundRefOf, type Watch, watch, watched } from './run-dispatch-withholding.ts'
import { lookedFor } from './run-lookup.ts'
import { compareEarlierReports } from './run-mismatch.ts'

/**
 * A provider that asks for more is asked again this soon, so that the run's time limit is still seen. Past the
 * limit, reconcileRun says how long to wait, and that is kept to.
 */
const MAX_LOOKUP_WAIT_MS = 60_000

/**
 * How long past its time limit a run waits for Grant to read what it needs of its own, in case the failure is
 * a moment's. Counted from the limit: the job may have failed long before it, for other reasons.
 */
const LIMIT_GRACE_MS = 2 * 60_000

export interface RunReconcileJobOptions {
    store: Pick<RunStore, 'getRunAdmission' | 'transition' | 'appendRunEvent' | 'listRunEvents'> &
        Pick<ConfigStore, 'getRevision'> &
        Pick<ConnectionStore, 'getConnection'> &
        Pick<GuardedCallbackResultStore, 'getRunDetail' | 'databaseTime' | 'recordCallbackMismatch'>
    /** What connectors are given. */
    runtime: ConnectorRuntimeOptions
    /** The queue's clock. */
    clock: Clock
    modules?: ReadonlyMap<string, ConnectorModule>
    log: { warn(fields: object, message: string): void }
}

const LOOK = 'Check the run at the provider before running the action again.'

/** Why a provider could not be asked, as the run keeps it. Its hint says to look first. */
const unable = ({ message, hint, words }: { message: string; hint: string; words: Words }) =>
    new ConnectorError('invalid_request', message, {
        retryable: false,
        sentToProvider: 'no',
        hint,
        hintLooksFirst: true,
        words
    })

/** Stopping is no verdict on a run; a job out of time is one on its provider. */
const stopping = (signal: AbortSignal) =>
    signal.aborted && (signal.reason as { name?: string } | undefined)?.name !== 'TimeoutError'

/** What one job's calls have in common. */
interface Calls {
    signal: AbortSignal
    seen: Watch
    /** The longest wait a failed call asked for. */
    waitMs: number
    warn(error: unknown): void
}

/** A failed call as it may be kept, and the wait it asked for. */
function failed(error: unknown, calls: Calls) {
    if (!(error instanceof ConnectorError)) calls.warn(error)
    else {
        const wait = error.options.retryAfterMs
        // What is not a number of milliseconds would make a date the queue cannot keep.
        if (Number.isFinite(wait)) calls.waitMs = Math.max(calls.waitMs, wait as number)
    }

    return failureOf(error, calls.signal, calls.seen)
}

/** One provider call, cut off with the job's time even if the connector does not heed its signal. */
async function call<T>(calls: Calls, ask: () => Promise<T>): Promise<T> {
    const late = () => {
        const { message, words } = said('failure.not_answered', {
            message: 'The provider did not answer in time.'
        })
        return new ConnectorError('timeout', message, { retryable: true, sentToProvider: 'yes', words })
    }
    try {
        if (calls.signal.aborted) throw late()
        const overrun = new Promise<never>((_, reject) =>
            calls.signal.addEventListener('abort', () => reject(late()), { once: true })
        )

        return await Promise.race([ask(), overrun])
    } catch (error) {
        throw failed(error, calls)
    }
}

/** A report without whatever of it quotes a credential. Its status is one of a few fixed words. */
function heard(report: StatusReport, { quoted }: Watch): ProviderStatus {
    const { status, providerStatus, note, links, finishedAt } = report

    return {
        status,
        providerStatus: quoted(providerStatus) ? 'withheld' : providerStatus,
        ...(note !== undefined && !quoted(note) && { note }),
        ...(links !== undefined && !quoted(links) && { links }),
        ...(finishedAt !== undefined && { finishedAt })
    }
}

type Binding = Pick<ReconcileRunInput, 'target' | 'resultMode'>

/** Nothing can be asked: the run has its time limit, and `why` is kept on it. */
function blind(why: unknown): Binding {
    const target: ReconcileTarget = {
        correlate: () => Promise.reject(why),
        status: () => Promise.reject(why)
    }
    return { resultMode: 'provider_status', target }
}

export function runReconcileHandler({
    store,
    runtime,
    clock,
    modules = MODULES,
    log
}: RunReconcileJobOptions): JobHandler {
    /**
     * How the run's provider is asked about it: what that needs of Grant's own is read here, and no provider
     * is called.
     */
    async function bind(run: RunDetail, scope: OrgScope, calls: Calls): Promise<Binding> {
        const snapshot = await readRunDispatchSnapshot(store, scope, run.id)
        if (!snapshot)
            return blind(
                unable(
                    said('failure.settings_unread', {
                        message:
                            'The settings this run was started with could not be read, so Grant cannot ask its provider.',
                        hint: 'Check the run at the provider before running the action again, and ask a Grant administrator to check the stored configuration revisions.'
                    })
                )
            )

        const { projectId } = snapshot.admission
        const { kind, connection: connectionId } = snapshot.action.executor
        const manifest = [...modules.values()]
            .flatMap((module) => module.manifest.executors ?? [])
            .find((executor) => executor.kind === kind)
        const connection = connectionId ? await store.getConnection(scope, connectionId) : undefined
        // An executor that takes no connection, such as a checklist, has no provider to ask.
        const provided = EXECUTOR_CAPABILITIES[kind].connection
        // A kind this Grant has no connector for is asked all the same: opening it says why nothing can be,
        // and the run is looked at again as any other, so that a server that has the connector can settle it.
        const searchable = provided && manifest?.correlation !== 'none'
        const followable = provided && manifest?.supportsStatus !== false
        // Only an executor that can search for a run needs what its claim kept.
        const events = searchable && run.dispatchUncertain ? await store.listRunEvents(run.id) : []

        /** The executor on the connection as it is now; creating it sends nothing. */
        function open(): Executor {
            if (!connection)
                throw unable(
                    said('failure.connection_gone', {
                        message:
                            'The connection of this run no longer exists, so Grant cannot ask its provider.',
                        hint: 'Check the run at the provider before running the action again. Choose a connection for the action and publish, for later runs.'
                    })
                )
            if (connection.status === 'disabled')
                throw unable(
                    said('failure.connection_disabled', {
                        params: { name: connection.name },
                        message: `The connection \`${connection.name}\` is turned off, so Grant cannot ask its provider.`,
                        hint: 'Turn the connection on, or check the run at the provider before running the action again.'
                    })
                )

            try {
                const module = modules.get(connection.kind)
                const executor =
                    module &&
                    module.create(
                        watched(
                            runContext(runtime, connection, calls.signal, {
                                projectId,
                                manifest: module.manifest
                            }),
                            calls.seen,
                            { runId: run.id }
                        )
                    ).executors?.[kind]
                if (executor) return executor
            } catch (error) {
                calls.warn(error)
            }
            throw unable(
                said('failure.connector_missing', {
                    params: { kind, name: connection.name },
                    message: `This Grant cannot ask about a \`${kind}\` run on the connection \`${connection.name}\`.`,
                    hint: LOOK
                })
            )
        }

        const cannotLook = () =>
            unable(
                said('failure.cannot_look', {
                    params: { kind },
                    message: `This Grant cannot look for a run of \`${kind}\`.`,
                    hint: LOOK
                })
            )
        const cannotAsk = () =>
            unable(
                said('failure.cannot_ask', {
                    params: { kind },
                    message: `This Grant cannot read the status of a run of \`${kind}\`.`,
                    hint: LOOK
                })
            )
        const target: ReconcileTarget = {
            ...(searchable && {
                async correlate(since) {
                    const executor = open()
                    if (!executor.correlate) throw cannotLook()
                    const request = lookedFor(events)
                    if (!request)
                        throw unable(
                            said('failure.nothing_to_look_for', {
                                message: 'Grant did not keep what it needs to look for this run.',
                                hint: 'Check the provider for a run before running the action again.'
                            })
                        )
                    const found = await call(calls, async () => executor.correlate?.(request, since))
                    if (!found) return undefined

                    const { ref, withheld } = foundRefOf(found, run.id, calls.seen)
                    // A run whose id may not be kept is not taken for "nothing found" either.
                    if (!ref)
                        throw unable(
                            said('failure.unkept_reference', {
                                message:
                                    'What the provider calls this run is not kept: it may quote a credential, or cannot be stored.',
                                hint: 'Check the provider for the run before running the action again.'
                            })
                        )
                    if (withheld.length)
                        log.warn(
                            { runId: run.id, withheld },
                            'part of what the provider answered is not kept: it may quote a credential, or cannot be stored'
                        )

                    return ref
                }
            }),
            ...(followable && {
                async status(ref, state) {
                    const executor = open()
                    if (!executor.status) throw cannotAsk()

                    return heard(
                        await call(calls, async () => executor.status?.(ref, state) as Promise<StatusReport>),
                        calls.seen
                    )
                }
            })
        }

        // Every kind has a first mode; without one the provider would not be asked.
        return { resultMode: resultModeOf(snapshot.action) ?? 'manual', target }
    }

    return async (job, { signal }) => {
        const runId = (job.payload as { runId?: unknown } | null)?.runId

        if (typeof runId !== 'string' || !job.orgId)
            throw new PermanentJobError(
                'invalid_payload',
                'A run.reconcile job names no run of an organization. The next scan queues it again.'
            )

        const scope = { orgId: job.orgId }
        const run = await store.getRunDetail(runId)
        if (run?.orgId !== scope.orgId) return
        const compare = (provider: RunStatus) =>
            compareEarlierReports({ store, log }, { id: runId, ...scope }, provider)
        // The job that ended it may have stopped before comparing, and no scan looks at an ended run again.
        if (endedByProvider(run)) {
            if ((await readResultMode(store, scope, runId)) === 'provider_status') await compare(run.status)
            return
        }
        // Not the reconciler's: nothing is bound, nor asked.
        if (run.status !== 'running' && !(run.status === 'queued' && run.dispatchUncertain)) return

        const calls: Calls = {
            signal,
            seen: watch(),
            waitMs: 0,
            warn: (error) => log.warn({ runId, ...errorFields(error) }, 'a provider could not be asked')
        }
        let binding: Binding
        try {
            binding = await bind(run, scope, calls)
        } catch (error) {
            // Grant failing to read is no verdict on a run: try again later. A while past its time limit a
            // run ends whatever can be read.
            const limit = run.timeoutAt?.getTime()
            if (limit === undefined || (await store.databaseTime()).getTime() < limit + LIMIT_GRACE_MS)
                throw error
            calls.warn(error)
            binding = blind(
                unable(
                    said('failure.reads_failed', {
                        message: 'Grant could not read what it needs to ask the provider.',
                        hint: 'Check the run at the provider, and Grant’s server log and database, before running the action again.'
                    })
                )
            )
        }
        const outcome = await reconcileRun(
            { runs: store, clock: { now: () => store.databaseTime() } },
            { runId, ...binding, abandoned: () => stopping(signal) }
        )

        if (outcome.kind === 'pending') {
            // Kept open, so that the next look comes when it is due and not with the next scan.
            const wait = Math.max(outcome.afterMs, Math.min(calls.waitMs, MAX_LOOKUP_WAIT_MS))
            throw new DeferJob(
                new Date(clock.now().getTime() + wait),
                'what became of the run is not known yet'
            )
        }
        if (outcome.kind === 'timed_out' || outcome.kind === 'dispatch_failed')
            log.warn({ runId, outcome: outcome.kind }, 'a run was ended by the reconciler')

        const ended =
            outcome.kind === 'succeeded' || outcome.kind === 'failed' || outcome.kind === 'cancelled'
        // The run has ended whatever happens here: a failure fails the job, so that it is tried again.
        if (ended && binding.resultMode === 'provider_status') await compare(outcome.kind)
    }
}
