// SPDX-License-Identifier: Apache-2.0
// What the run routes tell of a person's action, and the facts of a run its event carries: read back after
// the write, so the place and the release tag are as the run was admitted rather than guessed.

import type { GuardedCallbackResultStore, ReleaseStore, RunStore } from '@grantgate/db'
import type { Caller } from './client-ip.ts'

export type RunAuditAction =
    | 'run.started'
    | 'run.warning_acknowledged'
    | 'run.approved'
    | 'run.rejected'
    | 'run.cancelled'
    | 'run.finished'

export type RunAuditEvent = Caller & {
    type: RunAuditAction
    orgId: string
    actor: string
    runId: string
    projectId: string
    /** Where it was asked to run, as admitted; null for a run that was never admitted. */
    actionId: string | null
    environmentId: string | null
    number: number | null
    releaseTag: string | null
    /** What the person said, already redacted where the route redacts it. */
    reason?: string
    /** `run.warning_acknowledged`: the rules that warned. */
    ruleIds?: readonly string[]
    /** The stored time of the action, when a retry or read-back records it after the fact. */
    at?: Date
}

/** What a route knows of the action: the rest is read of the run. */
export type RunAuditBase = Caller & {
    type: RunAuditAction
    orgId: string
    actor: string
    runId: string
    reason?: string
    ruleIds?: readonly string[]
    at?: Date
}

export type RunAuditReads = Pick<GuardedCallbackResultStore, 'getRunDetail'> &
    Pick<RunStore, 'getRunAdmission'> &
    Pick<ReleaseStore, 'getReleaseSummary'>

/**
 * One person's action on a run, with what tells its story: the run's number, and the action, place and
 * release tag as the run was admitted. Undefined when neither the run nor its admission can be read.
 */
export async function runAuditEvent(
    store: RunAuditReads,
    base: RunAuditBase
): Promise<RunAuditEvent | undefined> {
    const scope = { orgId: base.orgId }
    const [run, admission] = await Promise.all([
        store.getRunDetail(base.runId),
        store.getRunAdmission(scope, base.runId)
    ])
    const projectId = run?.projectId ?? admission?.projectId

    if (projectId === undefined) return undefined

    const release = admission && (await store.getReleaseSummary(scope, admission.releaseId))

    return {
        ...base,
        ...(base.at === undefined &&
            base.type === 'run.started' &&
            run !== undefined && { at: run.createdAt }),
        // A replayed start keeps the reason it was admitted with.
        ...(base.reason === undefined &&
            base.type === 'run.started' &&
            admission?.reason != null && { reason: admission.reason }),
        projectId,
        number: run?.number ?? null,
        actionId: admission?.actionId ?? null,
        environmentId: admission?.environmentId ?? null,
        releaseTag: release?.tag ?? null
    }
}
