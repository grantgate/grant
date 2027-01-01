// SPDX-License-Identifier: Apache-2.0
// The `run.dispatch` job (09 §8.3–§8.4): judge a queued run again, build its request and give it to its
// executor through dispatchRun. A checklist has nothing to send: it starts running for people to work through
// (11 §19).
//
// At most one send, whatever dies when: only dispatchRun calls the executor, after a claim that marks the
// run as possibly sent, and the claim is let go only when nothing left. So nothing here has to know how far
// an earlier delivery got. A job that finds the run claimed, or no longer queued, has nothing to do.
//
// A job's attempts count only the claims of it that ended badly (a crash, its time running out): every
// planned return is a deferral. dispatchRun's attempts are the claims of the run recorded on it, less those
// given back because Grant was stopping.

import { ORG_ROLES, permissionsOfOrgRole } from '@grantgate/auth'
import { parseDuration } from '@grantgate/config-model'
import { readChecklist } from '@grantgate/connector-manual'
import {
    base64UrlEncode,
    ConnectorError,
    type ConnectorModule,
    type Executor
} from '@grantgate/connector-sdk'
import {
    type Clock,
    DEFAULT_RUN_TIMEOUT_MS,
    type DispatchTarget,
    dispatchRun,
    type OrgScope,
    type RunTokens,
    spentDispatchAttempts,
    startLocalRun
} from '@grantgate/core'
import { LOCK_SECONDS, type RunStore } from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import { type ConnectorRuntimeOptions, runContext } from './connector-runtime.ts'
import { type LocalExecutorKind, MODULES, registryOf, runsLocally } from './connectors.ts'
import { errorFields, logFields } from './error-text.ts'
import { DeferJob, JOB_TIMEOUT_MS, type JobHandler, PermanentJobError, wait } from './jobs.ts'
import {
    type DispatchPreflight,
    type DispatchPreflightReads,
    type DispatchRefusal,
    LONGEST_PUT_OFF_MS,
    preflightRunDispatch,
    putOffUntil,
    SEND_WITHIN_MS
} from './run-dispatch-preflight.ts'
import { recording } from './run-dispatch-record.ts'
import { endRefusedRun, type RunRefusalOptions } from './run-dispatch-refusal.ts'
import {
    type BuiltDispatch,
    buildDispatchRequest,
    type DispatchFacts,
    renderChecklist
} from './run-dispatch-request.ts'
import { acceptedOf, failureOf, type Watch, watch, watched } from './run-dispatch-withholding.ts'
import { lookupOf } from './run-lookup.ts'
import { projectRolesOf } from './run-shared.ts'

/** How often one delivery judges again when what it judged moved under it. */
const JUDGINGS = 3
const MIN_WAIT_MS = 5_000
const MAX_WAIT_MS = 5 * 60_000
const STORE_DOWN_WAIT_MS = 60_000
/** Of the job's claim, what no retry of a write starts in: a try under way and the job's end need it. */
const CLAIM_MARGIN_MS = 10_000

export interface RunDispatchJobOptions {
    store: DispatchPreflightReads &
        RunRefusalOptions['store'] &
        Pick<RunStore, 'appendRunEvent' | 'getRunPeople' | 'listRunEvents'>
    /** What connectors are given; its `baseUrl` is also where runs are found. */
    runtime: ConnectorRuntimeOptions
    tokens: RunTokens
    /** The queue's clock. */
    clock: Clock
    modules?: ReadonlyMap<string, ConnectorModule>
    /** The wait between tries of a write that records what a send led to. */
    pause?: (ms: number) => Promise<void>
    log: { warn(fields: object, message: string): void; error(fields: object, message: string): void }
}

type Verdict = Extract<DispatchPreflight, { kind: 'send' }>
/** `done`: nothing left for this job. `again`: what was judged moved, so judge it anew. */
type Step = 'done' | 'again'

/**
 * Why a claimed run is not to be sent after all, or nothing. Besides the job's signal, the claim's age is
 * judged by the database's clock: a paused machine wakes with its timers where they stood, so the signal may
 * not have fired though the job's time is long over, and the run may since have been cancelled by hand. It is
 * judged once, before the connector has the run: that makes sending a cancelled run much less likely,
 * not impossible.
 */
async function whyNotToSend(claimedAt: Date, now: () => Promise<Date>, signal: AbortSignal) {
    const age = await now().then(
        (at) => at.getTime() - claimedAt.getTime(),
        () => Number.NaN
    )
    const unsent = (
        code: 'cancelled' | 'timeout' | 'unavailable',
        { message, hint, words }: { message: string; hint?: string; words: Words }
    ) => {
        const options = { retryable: true, sentToProvider: 'no' as const, words, ...(hint && { hint }) }

        return new ConnectorError(code, message, options)
    }
    const hint =
        'Check how long Grant’s database and the provider take to answer, then request the run again.'

    // The signal is asked after the read, so that a stop during it is seen.
    if (signal.aborted && (signal.reason as { name?: string } | undefined)?.name !== 'TimeoutError')
        return unsent(
            'cancelled',
            said('failure.stopped_unsent', { message: 'Grant stopped before it sent this run.' })
        )
    if (signal.aborted || age >= JOB_TIMEOUT_MS)
        return unsent(
            'timeout',
            said('failure.job_timeout', {
                message: 'The time a job has ran out before this run could be sent, so nothing was sent.',
                hint
            })
        )
    if (Number.isNaN(age))
        return unsent(
            'unavailable',
            said('failure.wait_unread', {
                message:
                    'The database did not say how long this run had waited to be sent, so nothing was sent.',
                hint
            })
        )
    return undefined
}

function targetOf(
    executor: Executor,
    built: Extract<BuiltDispatch, { ok: true }>,
    signal: AbortSignal,
    now: () => Promise<Date>,
    seen: Watch,
    warn: (withheld: string[]) => void
): DispatchTarget {
    return {
        // What the reconciler looks for the run with, should the answer not say which it is.
        ...(executor.correlate && { lookup: lookupOf(built.request('')) }),
        async dispatch(token, claimedAt) {
            const refusal = await whyNotToSend(claimedAt, now, signal)
            if (refusal) throw refusal

            const request = built.request(token)
            seen.add(token)
            // As JSON it holds the token in the clear; as a header it does not.
            if (request.grantContext) seen.add(base64UrlEncode(JSON.stringify(request.grantContext)))

            let result: Awaited<ReturnType<Executor['dispatch']>>
            try {
                result = await executor.dispatch(request)
            } catch (error) {
                throw failureOf(error, signal, seen)
            }
            const { accepted, withheld } = acceptedOf(result, request.run.id, seen)
            try {
                if (withheld.length) warn(withheld)
            } catch {
                // The log failed. The provider accepted all the same.
            }
            return accepted
        }
    }
}

const delivered = (job: Parameters<JobHandler>[0]) => {
    const runId = (job.payload as { runId?: unknown } | null)?.runId

    if (typeof runId !== 'string' || !job.orgId)
        throw new PermanentJobError(
            'invalid_payload',
            'A run.dispatch job names no run of an organization. Start a new run.'
        )

    return { runId, scope: { orgId: job.orgId } satisfies OrgScope }
}

export function runDispatchHandler({
    store,
    runtime,
    tokens,
    clock,
    modules = MODULES,
    pause = wait,
    log
}: RunDispatchJobOptions): JobHandler {
    const registry = registryOf([...modules.values()].map((module) => module.manifest))

    return async (job, { signal }) => {
        const { runId, scope } = delivered(job)
        /** The job was claimed just now, for LOCK_SECONDS by the queue's clock. */
        const retryUntil = clock.now().getTime() + LOCK_SECONDS * 1000 - CLAIM_MARGIN_MS
        const report = { error: (message: string) => log.error({ runId }, message) }
        const later = (ms: number, reason: string) =>
            new DeferJob(new Date(clock.now().getTime() + ms), reason)
        /** Whether Grant is shutting down, rather than this job out of its time. */
        const stopping = () =>
            signal.aborted && (signal.reason as { name?: string } | undefined)?.name !== 'TimeoutError'
        /**
         * Ends a wait between tries when Grant starts to stop: what is left to record goes at once. A job
         * already out of its time is not told of the stop: it tries on to the end of its claim, and the stop
         * does not wait for it.
         */
        const halted = new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => stopping() && resolve(), { once: true })
        )
        /**
         * Before the claim, stopping leaves the run as it is. A server that stops costs the job no attempt; a
         * job out of time does, so that one which never fits its time comes to its last claim.
         */
        const unlessStopped = () => {
            if (!signal.aborted) return
            if (!stopping()) throw signal.reason
            throw later(0, 'stopped before the run was claimed')
        }

        async function end(refusal: DispatchRefusal): Promise<Step> {
            if ((await endRefusedRun({ store, log: report }, refusal)) !== 'ended') return 'again'

            log.warn({ runId, code: refusal.code }, 'a run was ended without being sent')
            return 'done'
        }

        /** The run, only while this job may still end or send it. */
        async function unsent() {
            const run = await store.getRunDetail(runId)

            return run?.orgId === scope.orgId && run.status === 'queued' && !run.dispatchUncertain
                ? run
                : undefined
        }

        /**
         * No verdict this time: leave the run alone and come back, though not for ever. A run that still
         * cannot be judged long after it was last written, or after its retry was put off to, is ended as
         * never sent, so that it does not keep its lock for good.
         */
        async function postpone(why: string): Promise<Step> {
            unlessStopped()
            let wait = STORE_DOWN_WAIT_MS

            log.warn({ runId }, `a run could not be sent yet: ${why}`)
            try {
                const run = await unsent()
                if (!run) return 'done'
                const due = Math.max(run.updatedAt.getTime(), putOffUntil(run) ?? 0)
                const waited = (await store.databaseTime()).getTime() - due
                const ended =
                    waited >= SEND_WITHIN_MS &&
                    (await end({
                        runId,
                        expectedVersion: run.version,
                        code: 'dispatch_not_judged',
                        ...said('failure.not_judged', {
                            message:
                                'Grant could not check this run for an hour, so it was not sent. Ask a Grant administrator to look up this run in the server log, then start a new run.'
                        })
                    }))
                if (ended === 'done') return 'done'
                // Until the retry it was put off to; past that, longer the longer it has waited.
                const next = waited < 0 ? -waited : waited / 4
                wait = Math.min(Math.max(next, MIN_WAIT_MS), MAX_WAIT_MS)
            } catch (error) {
                log.error({ runId, ...logFields(error) }, 'cannot read a run that waits to be sent')
            }

            throw later(wait, 'the run could not be judged')
        }

        /** The executor for the judged connection; its creation sends nothing. */
        function executorOf({ snapshot, connection, project }: Verdict, seen: Watch): Executor | undefined {
            const { kind } = snapshot.action.executor
            const module = connection && modules.get(connection.kind)
            if (!connection || !module) return undefined

            try {
                const run = { projectId: project.id, manifest: module.manifest }
                const ctx = runContext(runtime, connection, signal, run)

                return module.create(watched(ctx, seen, { runId })).executors?.[kind]
            } catch (error) {
                log.error({ runId, ...errorFields(error) }, 'a connector could not be started')
                return undefined
            }
        }

        /** What the request is made of, beyond the verdict. Undefined: it moved since it was judged. */
        async function factsOf({
            run,
            snapshot,
            project,
            release,
            deploymentRuns,
            calendar,
            now
        }: Verdict): Promise<DispatchFacts | undefined> {
            const people = await store.getRunPeople(scope, runId)
            if (!people?.requester) return undefined
            const [member] = await store.listApprovalCandidates(scope, project.id, now, people.requester.id)
            if (!member) return undefined
            const held = member.orgRole.split(',').map((role) => role.trim())
            const events = await store.listRunEvents(runId)

            return {
                run,
                snapshot,
                project,
                release,
                deploymentRuns,
                calendar,
                now,
                source: people.source,
                actor: {
                    ...people.requester,
                    name: people.requester.name ?? '',
                    orgRole: ORG_ROLES.find((role) => held.includes(role)) ?? null,
                    roles: projectRolesOf(
                        member.projectRoles,
                        permissionsOfOrgRole(member.orgRole).has('org.manage')
                    )
                },
                approvers: people.approvers,
                attempt: 1 + spentDispatchAttempts(events),
                baseUrl: runtime.baseUrl
            }
        }

        const refusing =
            (verdict: Verdict) =>
            (code: DispatchRefusal['code'], { message, words }: { message: string; words?: Words }) =>
                end({
                    runId,
                    expectedVersion: verdict.claim.expectedVersion,
                    code,
                    message,
                    ...(words && { words })
                })

        /** Nothing is sent for a checklist, so there is no executor to make, nor a claim or token to take. */
        async function startChecklist(verdict: Verdict): Promise<Step> {
            const { id, executor, result } = verdict.snapshot.action
            const refuse = refusing(verdict)
            const read = readChecklist(executor.config)
            if (!read.ok)
                return refuse(
                    'dispatch_checklist_invalid',
                    said('failure.checklist_invalid', {
                        params: { action: id, problem: read.problem },
                        message: `The checklist of the action \`${id}\` cannot be used, so this run was not started: ${read.problem}. Ask a project builder to fix it and publish, then start a new run.`
                    })
                )

            const facts = await factsOf(verdict)
            unlessStopped()
            if (!facts) return 'again'
            const built = renderChecklist(facts, read.checklist)
            if (!built.ok) return refuse('dispatch_template_failed', built)

            const outcome = await startLocalRun(
                { runs: store, clock: { now: () => store.databaseTime() } },
                {
                    runId,
                    ...verdict.claim,
                    timeoutMs: parseDuration(result.timeout) ?? DEFAULT_RUN_TIMEOUT_MS,
                    // `items` holds what people tick. The words are rendered once, so all read the same.
                    executorState: { items: {}, renderedText: built.text }
                }
            )

            return outcome.kind === 'rejudge' || (outcome.kind === 'skipped' && outcome.status === 'changed')
                ? 'again'
                : 'done'
        }

        /** What is run without a connector: one for each kind that publish takes as run by the server. */
        const local: Record<LocalExecutorKind, (verdict: Verdict) => Promise<Step>> = {
            'manual.checklist': startChecklist
        }

        async function send(verdict: Verdict): Promise<Step> {
            const { kind } = verdict.snapshot.action.executor
            if (runsLocally(kind)) return local[kind](verdict)
            const seen = watch()
            const refuse = refusing(verdict)
            const executor = executorOf(verdict, seen)

            if (!executor)
                return refuse(
                    'dispatch_executor_unavailable',
                    said('failure.no_executor', {
                        params: { kind },
                        message: `This Grant cannot run a \`${kind}\` action, so this run was not sent. Choose another executor for the action, or check its connection, publish, then start a new run.`
                    })
                )

            const facts = await factsOf(verdict)
            unlessStopped()
            if (!facts) return 'again'
            const built = buildDispatchRequest(facts)
            if (!built.ok) return refuse('dispatch_template_failed', built)

            const outcome = await dispatchRun(
                {
                    runs: recording(store, {
                        log,
                        left: () => (stopping() ? 0 : retryUntil - clock.now().getTime()),
                        pause: (ms) => Promise.race([pause(ms), halted])
                    }),
                    clock: { now: () => store.databaseTime() },
                    tokens: {
                        ...tokens,
                        // Asked for right before the claim.
                        issue: async () => {
                            unlessStopped()
                            return tokens.issue()
                        }
                    }
                },
                {
                    runId,
                    target: targetOf(
                        executor,
                        built,
                        signal,
                        () => store.databaseTime(),
                        seen,
                        (withheld) =>
                            log.warn(
                                { runId, withheld },
                                'part of what the provider answered is not kept: it may quote a credential, or cannot be stored'
                            )
                    ),
                    attempt: facts.attempt,
                    stopping,
                    ...verdict.claim,
                    timeoutMs: built.timeoutMs,
                    fireAndForget: built.fireAndForget
                }
            )

            switch (outcome.kind) {
                case 'retry':
                case 'waiting':
                    // Longer than a run is kept: judging it again ends it now, not after that wait.
                    if (outcome.afterMs > LONGEST_PUT_OFF_MS) return 'again'
                    throw later(outcome.afterMs, 'the provider is to be asked again later')
                case 'rejudge':
                    return 'again'
                case 'skipped':
                    return outcome.status === 'changed' || outcome.status === 'queued' ? 'again' : 'done'
                case 'dispatch_failed':
                case 'uncertain':
                    log.warn({ runId, outcome: outcome.kind }, 'a run was not confirmed as started')
                    return 'done'
                default:
                    return 'done'
            }
        }

        async function judge(): Promise<Step> {
            const verdict = await preflightRunDispatch({ store, registry, log: report }, scope, runId)
            // Once stopping is seen, nothing more is written of a run that is not claimed.
            unlessStopped()

            switch (verdict.kind) {
                case 'gone':
                    return 'done'
                case 'retry':
                    return verdict.reason === 'changed' ? 'again' : postpone('it could not be read')
                case 'refused':
                    return end(verdict)
                default:
                    return send(verdict)
            }
        }

        try {
            // After others that ended badly, one claim short of the job's last, so that one is left should this
            // one die or fail to put itself back: a run must not stay queued, and locked, with no job.
            if (job.attempts > 1 && job.attempts >= job.maxAttempts - 1) {
                const run = await unsent()
                unlessStopped()
                if (!run) return
                const ended = await end({
                    runId,
                    expectedVersion: run.version,
                    code: 'dispatch_gave_up',
                    ...said('failure.gave_up', {
                        message:
                            'The job that sends this run failed repeatedly before it could, so it was not sent. Ask a Grant administrator to look up this run in the server log, then start a new run.'
                    })
                })
                if (ended !== 'done') throw later(STORE_DOWN_WAIT_MS, 'the run could not be ended')
                return
            }

            for (let judged = 0; judged < JUDGINGS; judged++) {
                unlessStopped()
                if ((await judge()) === 'done') return
            }
            await postpone('it kept changing while it was judged')
        } catch (error) {
            if (error instanceof DeferJob || (signal.aborted && error === signal.reason)) throw error

            log.error({ runId, ...errorFields(error) }, 'a run.dispatch job failed')
            // Whatever failed, what is recorded on the run says whether it may still be sent.
            await postpone('the job failed')
        }
    }
}
