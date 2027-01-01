// SPDX-License-Identifier: Apache-2.0
// What the person reading a run could send about it (12 §14), and whose approvals still count: judged by the
// functions the approve, reject, tick and finish routes judge by, with nothing written, so a page offers no
// button that they would refuse.

import { isRunApproverEligible } from '@grantgate/auth'
import type { ProjectConfig } from '@grantgate/config-model'
import { redactSecrets } from '@grantgate/core'
import type { GuardedCallbackResultStore, ProjectRoleStore, ViewedRun } from '@grantgate/db'
import { said } from '@grantgate/words'
import { type OrgAccess, type OrgAuth, stepUpRefusal, wordedStepUp } from './org-access.ts'
import type { Problem } from './problem.ts'
import { evaluateRunDecision, STEP_UP_DECISION } from './run-decision.ts'
import type { admittedConfigs } from './run-view.ts'
import {
    evaluateRunWork,
    type RunWorkEvaluation,
    type RunWorkReads,
    type RunWorkRequest
} from './run-work.ts'

export type DecisionPorts = Parameters<typeof evaluateRunDecision>[0]
/** What says whether the reader could meet a step-up, too. */
type ApprovalPorts = DecisionPorts & { auth: Pick<OrgAuth, 'stepUpLacks'> }
type ConfigOf = ReturnType<typeof admittedConfigs>

type EligibilityReads = Pick<GuardedCallbackResultStore, 'databaseTime'> &
    Pick<ProjectRoleStore, 'listApprovalCandidates'>

/** As often as the routes judge a run that moves under them. */
export const ATTEMPTS = 3

/** Why nothing is offered of a run that moved at every one of those looks. */
export const KEPT_CHANGING = {
    code: 'run.busy',
    ...said('run.busy.mine', { title: 'The run kept changing while it was read' })
}
/** Why nothing is offered where the reads to judge by failed. */
export const NOT_JUDGED = {
    code: 'run.snapshot_unavailable',
    ...said('run.snapshot_unavailable.mine', { title: 'Grant could not check what you may do with this run' })
}

/** What the reads of one look at a run found of it and of what is published. One of each: nothing moved. */
interface Seen {
    runs: Set<string>
    versions: Set<number>
    published: Set<string | null>
}

/** As the row and the run as viewed both tell it. */
const stateOf = ({ status, updatedAt }: { status: string; updatedAt: Date }) =>
    `${status} ${updatedAt.getTime()}`

/** Turns a read of `store` into one that is made once for each set of arguments. One that fails is not kept. */
export const madeOnce =
    (store: object) =>
    <Args extends unknown[], Result>(read: (...args: Args) => Promise<Result>) => {
        const made = new Map<string, Promise<Result>>()

        return (...args: Args) => {
            const key = JSON.stringify(args)
            let result = made.get(key)
            if (!result) {
                result = read.apply(store, args)
                made.set(key, result)
                // What it threw says nothing of the row: the next to ask reads again.
                result.catch(() => made.delete(key))
            }
            return result
        }
    }

/**
 * The reads of a judgement, each made once: what one vote loads, the other is judged on. The run and its
 * project are read every time, which is how a judgement, and `seen`, notice that they moved.
 */
function readOnce(store: DecisionPorts['store'], seen: Seen): DecisionPorts['store'] {
    const once = madeOnce(store)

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
const FACTS = ['words', 'permission', 'reason', 'freezeReason', 'freezeEndsAt']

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
        const refusal = await stepUpRefusal(ports.auth, id, ...STEP_UP_DECISION, false, 'decision')
        return blockedBy(wordedStepUp(refusal, 'decision'))
    }
    const { title, words } = said('approval.duplicate.mine', { title: 'You have already decided' })
    return { code: 'approval.duplicate', title, words, decision: judged.decision }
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
 * `blocked` says why approving is refused, or else why rejecting is, and `rejectBlocked` why rejecting is.
 * `moved` when the run or what is published changed since it was read or between the reads made here: what
 * would be said of it might not agree.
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

    const mine = {
        canApprove: !approve,
        canReject: !reject,
        blocked: approve ?? reject,
        rejectBlocked: reject
    }

    return { mine, eligible }
}

/** The reads that ticking and finishing are judged on, each made once. */
function workReads(store: RunWorkReads): RunWorkReads {
    const once = madeOnce(store)

    return {
        getProject: once(store.getProject),
        getRunDetail: once(store.getRunDetail),
        databaseTime: once(store.databaseTime),
        listApprovalCandidates: once(store.listApprovalCandidates),
        getRunAdmission: once(store.getRunAdmission),
        getReleaseSummary: once(store.getReleaseSummary),
        getRevision: once(store.getRevision)
    }
}

/** Why the run would not take what was judged, null when it would. */
function workRefusal(judged: Exclude<RunWorkEvaluation, { kind: 'moved' }>) {
    if (judged.kind === 'ready') return null
    if (judged.kind === 'refused') {
        const { code, title, words, reason } = judged.problem
        return {
            code,
            title,
            ...(words !== undefined && { words }),
            ...(typeof reason === 'string' && { reason })
        }
    }
    // It has ended since it was read, as this asks.
    return {
        code: 'run.invalid_transition',
        ...said('run.invalid_transition.work_moved', { title: 'Run is not being worked on' })
    }
}

/**
 * On a run a person finishes, while it runs. `itemId` is any item of its checklist, when it has one. `blocked`
 * says why it cannot be marked succeeded, which is also why whatever else is refused here is: success asks all
 * that ticking and failing do, and more. Where there is no item to tick, `canTick` is false for no reason.
 */
export async function openWork(
    ports: RunWorkReads,
    access: OrgAccess,
    runId: string,
    itemId: string | undefined
) {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        // All three are judged on one set of reads, so that they cannot disagree.
        const reads = workReads(ports)
        const judge = (request: RunWorkRequest) => evaluateRunWork(reads, access, runId, request)
        const tick = itemId === undefined ? undefined : await judge({ kind: 'tick', itemId, checked: true })
        const fail = await judge({ kind: 'finish', to: 'failed' })
        const succeed = await judge({ kind: 'finish', to: 'succeeded' })
        // A publish came between the reads: all three are judged again.
        if (tick?.kind === 'moved' || fail.kind === 'moved' || succeed.kind === 'moved') continue

        return {
            canTick: tick?.kind === 'ready',
            canFinish: fail.kind === 'ready',
            canSucceed: succeed.kind === 'ready',
            blocked: workRefusal(succeed)
        }
    }

    return { canTick: false, canFinish: false, canSucceed: false, blocked: KEPT_CHANGING }
}
