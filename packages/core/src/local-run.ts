// SPDX-License-Identifier: Apache-2.0
// Starts a run that nothing is sent for, such as a checklist that people work through in Grant (.plan/11
// §19). One write takes it from `queued` to `running`, so there is no claim, run token or uncertain state:
// whatever dies, the run is either still queued or running, and starting it again is safe.

import type { DispatchEvidence, RunDetail, RunRepository, StoreClock, TimeWindow } from './ports.ts'

export interface LocalRunInput {
    runId: string
    /** What the run keeps while it is worked on. */
    executorState: Record<string, unknown>
    /** How long it has to finish. */
    timeoutMs: number
    /** As `DispatchInput`: what the caller's preflight judged, which must still hold at the write. */
    expectedVersion?: number
    timeWindow?: TimeWindow
    evidence?: DispatchEvidence
}

export type LocalRunOutcome =
    | { kind: 'running' }
    /** Still queued as it was read, but `timeWindow` or `evidence` no longer holds: judge the run again. */
    | { kind: 'rejudge' }
    /** The run is not there to start: it left `queued`, is the reconciler's, or was written meanwhile. */
    | { kind: 'skipped'; status: string }

/** Where a run stands that is not queued and unsent. */
const standing = (run: RunDetail | undefined) =>
    run?.dispatchUncertain ? 'uncertain' : (run?.status ?? 'missing')

export async function startLocalRun(
    { runs, clock }: { runs: Pick<RunRepository, 'getRunDetail' | 'transition'>; clock: StoreClock },
    { runId, executorState, timeoutMs, expectedVersion, timeWindow, evidence }: LocalRunInput
): Promise<LocalRunOutcome> {
    const run = await runs.getRunDetail(runId)
    if (run?.status !== 'queued' || run.dispatchUncertain) return { kind: 'skipped', status: standing(run) }
    if (expectedVersion !== undefined && run.version !== expectedVersion)
        return { kind: 'skipped', status: 'changed' }

    const now = await clock.now()
    const timeoutAt = new Date(now.getTime() + timeoutMs)
    const won = await runs.transition({
        id: run.id,
        from: ['queued'],
        to: 'running',
        now,
        expectedVersion: run.version,
        timeWindow,
        evidence,
        // Nothing is to be asked of anyone: the reconciler has only the time limit to look at.
        patch: { executorState, startedAt: now, timeoutAt, nextReconcileAt: timeoutAt },
        events: [
            {
                type: 'status_changed',
                fromStatus: 'queued',
                toStatus: 'running',
                actor: 'system',
                payload: {}
            }
        ]
    })
    if (won) return { kind: 'running' }

    const current = await runs.getRunDetail(run.id)
    const queued = current?.status === 'queued' && !current.dispatchUncertain
    // Versions only go up, so an unmoved run lost to the window or the evidence alone.
    if (queued && current.version === run.version && (timeWindow || evidence)) return { kind: 'rejudge' }

    return { kind: 'skipped', status: queued ? 'changed' : standing(current) }
}
