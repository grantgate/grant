// SPDX-License-Identifier: Apache-2.0
// Judge a signed-in person's tick or finish of a run that is worked on in Grant (.plan/11 §19, 12 §12.4), from
// current state. Who may, and what a success needs, is read from the revision the run was admitted with; who
// may run its action, from the published one. A project admin may also end a manual run as failed. The store
// checks the person and the run again as it writes.

import { permissionsOfOrgRole, sessionValidUntil } from '@grantgate/auth'
import { type RunStatus, resultModeOf } from '@grantgate/config-model'
import { type Checklist, readChecklist } from '@grantgate/connector-manual'
import { checklistTicks, mayWorkOnChecklist, missingForSuccess } from '@grantgate/core'
import type { EvaluatedRunWork, StoredRunDetail } from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import type { OrgAccess } from './org-access.ts'
import type { Problem } from './problem.ts'
import { revisionConfig } from './revision-hash.ts'
import { findRunInOrg, invalidConfig, type RunDecisionReads, runNotFound } from './run-decision.ts'
import { readRunDispatchSnapshot } from './run-dispatch-snapshot.ts'
import { mayRunAction, projectRolesOf, runView } from './run-shared.ts'

export type RunWorkReads = Pick<
    RunDecisionReads,
    | 'getProject'
    | 'getRunDetail'
    | 'databaseTime'
    | 'listApprovalCandidates'
    | 'getRunAdmission'
    | 'getReleaseSummary'
    | 'getRevision'
>

export type RunWorkRequest =
    | { kind: 'tick'; itemId: string; checked: boolean }
    | { kind: 'finish'; to: 'succeeded' | 'failed' }

export type RunWorkEvaluation =
    | { kind: 'refused'; problem: Problem }
    /** The published revision moved during the reads: evaluate again. */
    | { kind: 'moved' }
    /** The run already ended as asked: there is nothing left to write. */
    | { kind: 'done'; run: StoredRunDetail; checklist?: Checklist }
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
            text: Object.hasOwn(texts, id) ? (texts[id] as string) : '',
            required,
            checked: ticks.has(id),
            ...ticks.get(id)
        }))
    }
}

const refused = (problem: Problem) => ({ kind: 'refused' as const, problem })
type Told = { title: string; detail: string; words: Words }
const refusal = (status: 403 | 409, code: string, answer: Told): Problem => ({ status, code, ...answer })
/** A refusal only a caller of the API can meet, as a page offers no such tick or finish: it has no id. */
const forCallers = (status: 409 | 422, code: string, title: string, detail: string): Problem => ({
    status,
    code,
    title,
    detail
})

export const workSessionChanged = refusal(
    409,
    'auth.session_changed',
    said('auth.session_changed.work', {
        title: 'The current session changed',
        detail: 'Check that you are signed in with the right account and organization, then send this again.'
    })
)
const noChecklist = forCallers(
    409,
    'run.not_checklist',
    'Run has no checklist',
    'Only a run of a checklist action has items to tick. Check which run you meant.'
)
const unknownItem = forCallers(
    422,
    'validation.failed',
    'Invalid tick',
    'The checklist of this run has no item with this `itemId`. Use the id of one of its items.'
)
const notManual = forCallers(
    409,
    'run.not_manual',
    'Run is not finished by hand',
    'The result of this run is reported by its provider or workflow, so a person cannot set it. Check the run there.'
)
const byRole = 'Ask a project admin for a role that can run this action.'
/** `awaitsPublish`: all that keeps the person out is that the action is no longer published. */
function notYours(completedBy: Checklist['completedBy'], awaitsPublish: boolean, manual: boolean): Problem {
    const title = 'You cannot work on this run'
    const admin = manual ? 'yes' : 'no'
    const always = manual ? ' A project admin can always finish it as failed.' : ''
    const forbidden = (answer: Told) => refusal(403, 'auth.forbidden', answer)
    if (Array.isArray(completedBy))
        return forbidden(
            said('auth.forbidden.work_roles', {
                params: { roles: [...completedBy], admin },
                title,
                detail: `Only someone with the role ${completedBy.join(' or ')} in this project can work on this run. Ask a project admin for one.${always}`
            })
        )
    if (awaitsPublish) {
        const unpublished = said('auth.forbidden.work_unpublished', {
            params: { admin },
            title: 'Its action is no longer published',
            detail: `The action of this run is no longer in the published configuration, so nobody may run it now. Ask a project builder to publish it again, or wait for the run to end at its time limit.${always}`
        })

        // Both are `auth.forbidden`: this tells a page which it is without reading the title.
        return { ...forbidden(unpublished), reason: 'ACTION_UNPUBLISHED' }
    }
    if (completedBy === 'requester')
        return forbidden(
            said('auth.forbidden.work_requester', {
                params: { admin },
                title,
                detail: `Only the person who asked for this run can work on it, while they may still run its action.${always}`
            })
        )

    return forbidden(
        said('auth.forbidden.work_runners', {
            params: { admin },
            title,
            detail: `Only someone who may run the action of this run can work on it. ${byRole}${always}`
        })
    )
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
/** The step of `workStep` that says the same, as `run.invalid_transition.work` words it. */
const WORK_STEPS = {
    created: 'starting',
    awaiting_approval: 'approval',
    blocked: 'blocked',
    queued: 'starting',
    running: 'unconfirmed',
    succeeded: 'ended',
    rejected: 'ended',
    expired: 'ended',
    cancelled: 'ended',
    failed: 'ended',
    dispatch_failed: 'not_started',
    timed_out: 'timed_out'
} as const satisfies Record<RunStatus, string>
const notRunning = (run: StoredRunDetail): Problem => ({
    ...refusal(
        409,
        'run.invalid_transition',
        said('run.invalid_transition.work', {
            params: { step: WORK_STEPS[run.status] },
            title: 'Run is not being worked on',
            detail: `The run is ${run.status}. ${workStep[run.status]}`
        })
    ),
    run: runView(run)
})

function incomplete(missing: readonly { id: string }[], run: StoredRunDetail): Problem {
    const texts = textsOf(run)
    const items = missing.map(({ id }) => ({ id, text: Object.hasOwn(texts, id) ? texts[id] : '' }))

    return {
        ...refusal(
            409,
            'run.checklist_incomplete',
            said('run.checklist_incomplete', {
                params: { items: items.map(({ id }) => id) },
                title: 'Required items are not ticked',
                detail: `The run cannot succeed yet. Tick ${items.map(({ id }) => `\`${id}\``).join(', ')}, or finish it as failed.`
            })
        ),
        missing: items
    }
}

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
    const current = published && revisionConfig(published, () => published.document)
    if (published?.status !== 'published' || !current) return refused(invalidConfig)

    const { kind, config } = snapshot.action.executor
    let checklist: Checklist | undefined
    if (kind === 'manual.checklist') {
        const read = readChecklist(config)
        if (!read.ok) return refused(invalidConfig)
        checklist = read.checklist
    }

    const action = current.actions.find(({ id }) => id === snapshot.action.id)
    const manual = resultModeOf(snapshot.action) === 'manual'
    const completedBy = checklist?.completedBy ?? 'runners'
    const orgWide = permissionsOfOrgRole(member.orgRole).has('org.manage')
    const person = {
        isRequester: run.actorId === `user:${userId}`,
        mayRun: !!action && mayRunAction(action, member),
        roles: projectRolesOf(member.projectRoles, orgWide)
    }
    // A run and its lock are never one person's to hold: a project admin may end it as failed, whatever the
    // action says or whether it is still published.
    const adminEnds =
        request.kind === 'finish' && request.to === 'failed' && person.roles.includes('project_admin')
    if (!adminEnds && !mayWorkOnChecklist(completedBy, person)) {
        // Whether publishing the action as the run was admitted with it would let them work.
        const couldRun = { ...person, mayRun: mayRunAction(snapshot.action, member) }
        const awaitsPublish = !action && mayWorkOnChecklist(completedBy, couldRun)

        return refused(notYours(completedBy, awaitsPublish, manual))
    }

    if (request.kind === 'tick') {
        if (!checklist) return refused(noChecklist)
        if (!checklist.items.some(({ id }) => id === request.itemId)) return refused(unknownItem)
    } else {
        // The store ends any running run: only this keeps a provider's result its own.
        if (!manual) return refused(notManual)
        if (run.status === request.to) return { kind: 'done', run, checklist }
    }
    if (run.status !== 'running' || run.dispatchUncertain) return refused(notRunning(run))

    // Before what a success needs: a session past its end is refused all three, and for that reason.
    const validUntil = sessionValidUntil(session, false)
    if (validUntil === undefined || !(now.getTime() < validUntil)) return refused(workSessionChanged)

    if (request.kind === 'finish' && checklist && request.to === 'succeeded') {
        const ticks = checklistTicks(checklist, run.executorState)
        const missing = missingForSuccess(checklist, ticks)
        if (missing.length) return refused(incomplete(missing, run))
    }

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
