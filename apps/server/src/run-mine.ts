// SPDX-License-Identifier: Apache-2.0
// What the person reading a run could send about it (12 §14), and whose approvals still count: judged by the
// functions the approve, reject, tick and finish routes judge by, with nothing written, so a page offers no
// button that they would refuse.

import { isRunApproverEligible } from '@grantgate/auth'
import type { ProjectConfig } from '@grantgate/config-model'
import { redactSecrets } from '@grantgate/core'
import type { GuardedCallbackResultStore, ProjectRoleStore, ViewedRun } from '@grantgate/db'
import { type OrgAccess, type OrgAuth, stepUpRefusal } from './org-access.ts'
import type { Problem } from './problem.ts'
import { evaluateRunDecision, STEP_UP_DECISION } from './run-decision.ts'
import type { admittedConfigs } from './run-view.ts'
import { evaluateRunWork, type RunWorkReads, type RunWorkRequest } from './run-work.ts'

export type DecisionPorts = Parameters<typeof evaluateRunDecision>[0]
/** What says whether the reader could meet a step-up, too. */
type ApprovalPorts = DecisionPorts & { auth: Pick<OrgAuth, 'stepUpLacks'> }
type ConfigOf = ReturnType<typeof admittedConfigs>

type EligibilityReads = Pick<GuardedCallbackResultStore, 'databaseTime'> &
    Pick<ProjectRoleStore, 'listApprovalCandidates'>

/** As often as the routes judge a run that moves under them. */
export const ATTEMPTS = 3

/** What the reads of one look at a run found of it and of what is published. One of each: nothing moved. */
interface Seen {
    runs: Set<string>
    versions: Set<number>
    published: Set<string | null>
}

/** As the row and the run as viewed both tell it. */
const stateOf = ({ status, updatedAt }: { status: string; updatedAt: Date }) =>
    `${status} ${updatedAt.getTime()}`

/**
 * The reads of a judgement, each made once: what one vote loads, the other is judged on. The run and its
 * project are read every time, which is how a judgement, and `seen`, notice that they moved.
 */
function readOnce(store: DecisionPorts['store'], seen: Seen): DecisionPorts['store'] {
    const once = <Args extends unknown[], Result>(read: (...args: Args) => Promise<Result>) => {
        const made = new Map<string, Promise<Result>>()

        return (...args: Args) => {
            const key = JSON.stringify(args)
            const result = made.get(key) ?? read.apply(store, args)
            made.set(key, result)
            return result
        }
    }

    return {
        getRunDetail: async (id) => {
            const run = await store.getRunDetail(id)
            if (run) {
                seen.runs.add(stateOf(run))
                seen.versions.add(run.version)
            }
            return run
        },
        getProject: async (id) => {
            const project = await store.getProject(id)
            if (project) seen.published.add(project.publishedRevisionId)
            return project
        },
        databaseTime: once(store.databaseTime),
        getRevision: once(store.getRevision),
        getRunDecisionRevision: once(store.getRunDecisionRevision),
        listApprovalCandidates: once(store.listApprovalCandidates),
        getReleaseSummary: once(store.getReleaseSummary),
        getRunAdmission: once(store.getRunAdmission),
        getRunApprovalDecision: once(store.getRunApprovalDecision),
        listRunStandardApprovers: once(store.listRunStandardApprovers)
    }
}

/** What else a refusal knows that a reader can use. */
const FACTS = ['permission', 'reason', 'freezeReason', 'freezeEndsAt']

/** Why a vote is refused, without what a refused POST says of the vote it did not record. */
const blockedBy = (problem: Problem) => ({
    code: problem.code,
    title: problem.title,
    ...Object.fromEntries(
        FACTS.flatMap((fact) => {
            if (!(fact in problem)) return []
            const value = problem[fact]
            // A freeze's reason is whatever its writer put there.
            return [[fact, typeof value === 'string' ? redactSecrets(value) : value]]
        })
    )
})

async function refusalOf(
    ports: ApprovalPorts,
    access: OrgAccess,
    runId: string,
    decision: 'approved' | 'rejected'
) {
    const judged = await evaluateRunDecision(ports, access, runId, { decision, comment: null })
    if (judged.kind === 'moved') return 'moved'
    if (judged.kind === 'ready') return null
    if (judged.kind === 'refused') {
        // As a POST would answer it, with nothing refused: this is a read.
        if (judged.problem.code !== 'auth.step_up_required') return blockedBy(judged.problem)
        const { id } = access.session.user
        return blockedBy(await stepUpRefusal(ports.auth, id, ...STEP_UP_DECISION, false))
    }
    return { code: 'approval.duplicate', title: 'You have already decided', decision: judged.decision }
}

/**
 * Who may approve the run now, by the published configuration and everyone's live roles, as a vote is judged.
 * Undefined when that configuration cannot say.
 */
async function mayApproveNow({ store }: DecisionPorts, configOf: ConfigOf, orgId: string, run: ViewedRun) {
    const revisionId = (await store.getProject(run.project.id))?.publishedRevisionId
    if (!revisionId) return undefined
    const config = await configOf({ ...run, configRevisionId: revisionId })
    return config && eligibleApprovers(store, config, orgId, run)
}

/** Which members may approve the run now by this configuration; undefined when it has no such run's action. */
export async function eligibleApprovers(
    store: EligibilityReads,
    config: ProjectConfig,
    orgId: string,
    run: Pick<ViewedRun, 'actorId' | 'actionId' | 'environmentId' | 'project'>
) {
    const action = config.actions.find(({ id }) => id === run.actionId)
    const environment = config.environments.find(({ id }) => id === run.environmentId) ?? null
    if (!action || (run.environmentId !== null && !environment)) return undefined
    const now = await store.databaseTime()
    const members = await store.listApprovalCandidates({ orgId }, run.project.id, now)

    return new Set(
        members
            .filter((member) => isRunApproverEligible(action, environment, run.actorId, member))
            .map(({ userId }) => userId)
    )
}

/**
 * For a waiting run as it was read: what the reader may decide, and who among all members may approve it now.
 * `blocked` says why approving is refused, or else why rejecting is. `moved` when the run or what is published
 * changed since it was read or between the reads made here: what would be said of it might not agree.
 */
export async function openApproval(
    ports: ApprovalPorts,
    access: OrgAccess,
    run: ViewedRun,
    configOf: ConfigOf
) {
    const seen: Seen = { runs: new Set([stateOf(run)]), versions: new Set(), published: new Set() }
    const loaded = { ...ports, store: readOnce(ports.store, seen) }
    const approve = await refusalOf(loaded, access, run.id, 'approved')
    if (approve === 'moved') return 'moved' as const
    const reject = await refusalOf(loaded, access, run.id, 'rejected')
    if (reject === 'moved') return 'moved' as const
    const eligible = await mayApproveNow(loaded, configOf, access.orgId, run)
    if (seen.runs.size > 1 || seen.versions.size > 1 || seen.published.size > 1) return 'moved' as const

    return { mine: { canApprove: !approve, canReject: !reject, blocked: approve ?? reject }, eligible }
}

async function takes(ports: RunWorkReads, access: OrgAccess, runId: string, request: RunWorkRequest) {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const judged = await evaluateRunWork(ports, access, runId, request)
        if (judged.kind !== 'moved') return judged.kind === 'ready'
    }
    return false
}

/** On a run a person finishes, while it runs. `itemId` is any item of its checklist, when it has one. */
export async function openWork(
    ports: RunWorkReads,
    access: OrgAccess,
    runId: string,
    itemId: string | undefined
) {
    return {
        canTick:
            itemId !== undefined &&
            (await takes(ports, access, runId, { kind: 'tick', itemId, checked: true })),
        canFinish: await takes(ports, access, runId, { kind: 'finish', to: 'failed' }),
        canSucceed: await takes(ports, access, runId, { kind: 'finish', to: 'succeeded' })
    }
}
