// SPDX-License-Identifier: Apache-2.0
// Judge a signed-in person's tick of a run's checklist (.plan/11 §19, 12 §12.4), from current state. Who may
// is read from the revision the run was admitted with; who may run its action, from the published one. The
// store checks the person and the run again as it writes.

import { permissionsOfOrgRole, sessionValidUntil } from '@grantgate/auth'
import { parseConfig, type RunStatus } from '@grantgate/config-model'
import { type Checklist, readChecklist } from '@grantgate/connector-manual'
import { checklistTicks, mayWorkOnChecklist } from '@grantgate/core'
import type { EvaluatedRunWork, RunStore, StoredRunDetail } from '@grantgate/db'
import type { OrgAccess } from './org-access.ts'
import type { Problem } from './problem.ts'
import { matchesRevisionHash } from './revision-hash.ts'
import { findRunInOrg, type RunDecisionReads, runNotFound } from './run-decision.ts'
import { readRunDispatchSnapshot } from './run-dispatch-snapshot.ts'
import { mayRunAction, projectRolesOf, runView } from './run-shared.ts'

export type RunWorkReads = Pick<
    RunDecisionReads,
    | 'getProject'
    | 'getRunDetail'
    | 'databaseTime'
    | 'listApprovalCandidates'
    | 'getRunAdmission'
    | 'getRevision'
> &
    Pick<RunStore, 'getDispatchState'>

export type RunWorkRequest = { kind: 'tick'; itemId: string; checked: boolean }

export type RunWorkEvaluation =
    | { kind: 'refused'; problem: Problem }
    /** The published revision moved during the reads: evaluate again. */
    | { kind: 'moved' }
    | { kind: 'ready'; run: StoredRunDetail; checklist?: Checklist; evidence: EvaluatedRunWork }

/** The words the run was started with, by item id. */
const textsOf = ({ executorState }: Pick<StoredRunDetail, 'executorState'>) =>
    (executorState?.renderedText as { items?: Record<string, string> } | undefined)?.items ?? {}

/** What is ticked of a run's checklist, as an answer shows it. */
export function progressOf({ items }: Checklist, run: Pick<StoredRunDetail, 'executorState'>) {
    const ticks = checklistTicks({ items }, run.executorState)
    const texts = textsOf(run)

    return {
        done: ticks.size,
        total: items.length,
        items: items.map(({ id, required }) => ({
            id,
            text: Object.hasOwn(texts, id) ? texts[id] : '',
            required,
            checked: ticks.has(id),
            ...ticks.get(id)
        }))
    }
}

const refused = (problem: Problem) => ({ kind: 'refused' as const, problem })
const refusal = (status: 403 | 409 | 422, code: string, title: string, detail: string): Problem => ({
    status,
    code,
    title,
    detail
})

export const workSessionChanged = refusal(
    409,
    'auth.session_changed',
    'The current session changed',
    'Check that you are signed in with the right account and organization, then send this again.'
)
const invalidConfig = refusal(
    409,
    'run.invalid_config',
    'Run configuration could not be verified',
    'Ask a Grant administrator to check the stored run and its configuration revisions.'
)
const noChecklist = refusal(
    409,
    'run.not_checklist',
    'Run has no checklist',
    'Only a run of a checklist action has items to tick. Check which run you meant.'
)
const unknownItem = refusal(
    422,
    'validation.failed',
    'Invalid tick',
    'The checklist of this run has no item with this `itemId`. Use the id of one of its items.'
)
const archived = refusal(
    409,
    'project.archived',
    'The project is archived',
    'Nothing can be ticked in an archived project.'
)

const byRole = 'Ask a project admin for a role that can run this action.'
function notYours(completedBy: Checklist['completedBy'], published: boolean): Problem {
    let detail: string
    if (Array.isArray(completedBy))
        detail = `Only someone with the role ${completedBy.join(' or ')} in this project can work on this run. Ask a project admin for one.`
    else if (!published)
        detail =
            'The action of this run is no longer in the published configuration, so nobody may run it now. Ask a project builder to publish it again, or wait for the run to end at its time limit.'
    else if (completedBy === 'requester')
        detail = 'Only the person who asked for this run can work on it, while they may still run its action.'
    else detail = `Only someone who may run the action of this run can work on it. ${byRole}`

    return refusal(403, 'auth.forbidden', 'You cannot work on this run', detail)
}

const over = 'It has ended, so nothing more can be recorded on it.'
/** Why nothing is recorded on a run that is not running, by its status. */
const workStep: Record<RunStatus, string> = {
    created: 'It has not started yet. Send this again in a moment.',
    awaiting_approval: 'It still waits for approval.',
    blocked: 'A freeze or lock holds it, so it has not started.',
    queued: 'It has not started yet. Send this again in a moment.',
    running: 'Grant has not confirmed that it started. Send this again in a moment.',
    succeeded: over,
    rejected: over,
    expired: over,
    cancelled: over,
    failed: over,
    dispatch_failed: 'It was never started, so nothing can be recorded on it.',
    timed_out:
        'It ran out of time, so nothing more can be recorded on it. Start a new run if the work is still needed.'
}
const notRunning = (run: StoredRunDetail): Problem => ({
    ...refusal(
        409,
        'run.invalid_transition',
        'Run is not being worked on',
        `The run is ${run.status}. ${workStep[run.status]}`
    ),
    run: runView(run)
})

/**
 * Load everything and judge: the person's live access, the run, its admitted settings and the published
 * action. Permission comes before what the run is, so someone who may not work on it learns nothing of where
 * it stands. There is no step-up: starting the run already asked for what its action needs.
 */
export async function evaluateRunWork(
    store: RunWorkReads,
    { orgId, session }: OrgAccess,
    runId: string,
    request: RunWorkRequest
): Promise<RunWorkEvaluation> {
    const userId = session.user.id
    const found = await findRunInOrg(store, orgId, runId)
    if (!found) return refused(runNotFound)
    const { run, project } = found
    const now = await store.databaseTime()
    const [member] = await store.listApprovalCandidates({ orgId }, project.id, now, userId)
    if (!member) return refused(runNotFound)

    const snapshot = await readRunDispatchSnapshot(store, { orgId }, run.id)
    const publishedId = project.publishedRevisionId
    if (!snapshot || !publishedId) return refused(invalidConfig)
    const scope = { orgId, projectId: project.id, exactId: true }
    const published = await store.getRevision(publishedId, scope)
    // A publish since the project was read: who may run the action is judged from the newer one.
    if (published?.status === 'superseded') return { kind: 'moved' }
    const current = published && parseConfig(published.document).config
    if (published?.status !== 'published' || !current || !matchesRevisionHash(published))
        return refused(invalidConfig)

    const { kind, config } = snapshot.action.executor
    let checklist: Checklist | undefined
    if (kind === 'manual.checklist') {
        const read = readChecklist(config)
        if (!read.ok) return refused(invalidConfig)
        checklist = read.checklist
    }

    const action = current.actions.find(({ id }) => id === snapshot.action.id)
    const completedBy = checklist?.completedBy ?? 'runners'
    const orgWide = permissionsOfOrgRole(member.orgRole).has('org.manage')
    const person = {
        isRequester: run.actorId === `user:${userId}`,
        mayRun: !!action && mayRunAction(action, member),
        roles: projectRolesOf(member.projectRoles, orgWide)
    }
    if (!mayWorkOnChecklist(completedBy, person)) return refused(notYours(completedBy, !!action))

    if (!checklist) return refused(noChecklist)
    if (!checklist.items.some(({ id }) => id === request.itemId)) return refused(unknownItem)
    if (run.status !== 'running' || run.dispatchUncertain) return refused(notRunning(run))

    const { admission } = snapshot
    const state = await store.getDispatchState(
        { orgId },
        {
            runId: run.id,
            projectId: project.id,
            releaseId: admission.releaseId,
            releaseRevision: admission.releaseRevision,
            actionId: admission.actionId,
            environmentId: admission.environmentId,
            rerun: snapshot.action.rerun
        }
    )
    if (state?.archived) return refused(archived)

    const validUntil = sessionValidUntil(session, false)
    if (validUntil === undefined || !(now.getTime() < validUntil)) return refused(workSessionChanged)

    return {
        kind: 'ready',
        run,
        checklist,
        evidence: {
            runId: run.id,
            projectId: project.id,
            publishedRevisionId: publishedId,
            session: {
                sessionId: session.session.id,
                userId,
                createdAt: session.session.createdAt,
                validUntil
            },
            access: {
                userId,
                orgRole: member.orgRole,
                verifiedEmail: member.verifiedEmail,
                roles: member.projectRoles
            }
        }
    }
}
