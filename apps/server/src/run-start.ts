// SPDX-License-Identifier: Apache-2.0
// Admit a session's run against the current published configuration and release (09 §7.2, 12 §13).

import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import {
    isFresh,
    isRunApproverEligible,
    ORG_ROLES,
    permissionsOfOrgRole,
    permissionsOfProjectRoles,
    sessionValidUntil
} from '@grantgate/auth'
import { canonicalJson, needsStepUp, parseConfig, slug } from '@grantgate/config-model'
import {
    actionAvailability,
    asksApproval,
    blockedByRules,
    type Clock,
    calendarAt,
    type DeploymentRun,
    evaluateActionRules,
    type IdGenerator,
    matchesActionTarget,
    type NewJob,
    namesTeamsOnly,
    newWorkBudget,
    readsDeployments,
    ruleEffectsFor,
    runApprovalPolicy,
    runLocks,
    runReleaseSnapshot,
    runRuleContext,
    storedText,
    type TOO_MUCH_TOGETHER,
    type TooLarge,
    tooLargeSaid,
    validateRunInputs
} from '@grantgate/core'
import type {
    ConfigStore,
    EvaluatedReplayExpiry,
    GuardedCallbackResultStore,
    ProjectRoleStore,
    ReleaseStore,
    RunReadStore,
    RunRow,
    RunStore
} from '@grantgate/db'
import { RunIdUnusableError, runJobKey, usableAccountId } from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import { type ClientIp, callerOf } from './client-ip.ts'
import {
    forbidden,
    type OrgAccess,
    type OrgAuth,
    orgAccess,
    stepUpRefusal,
    wordedStepUp
} from './org-access.ts'
import { cursorUuid } from './paging.ts'
import { type Problem, problem } from './problem.ts'
import { rateLimit } from './rate-limit.ts'
import { matchesRevisionHash } from './revision-hash.ts'
import { type RunAuditEvent, runAuditEvent } from './run-audit.ts'
import {
    accessOnceSent,
    calendarHold,
    clockSkewAnswer,
    confirmationOf,
    freezeRefusal,
    hasCalendarPolicy,
    inRunList,
    liveRoles,
    mayCancel,
    NEEDS_ACTION_RUN,
    projectRolesOf,
    recheckAccess,
    runView,
    timeWindowOf,
    unavailable,
    unusableId
} from './run-shared.ts'
import * as api from './run-start.docs.ts'
import { UNSTORABLE } from './unstorable.ts'

export interface RunStartOptions {
    auth: OrgAuth
    store: Pick<ConfigStore, 'getProject' | 'getRevision'> &
        Pick<ProjectRoleStore, 'listApprovalCandidates'> &
        Pick<ReleaseStore, 'getRelease' | 'getReleaseSummary'> &
        Pick<RunStore, 'createRun' | 'expireRunApprovalForReplay' | 'findRunRequest' | 'getRunAdmission'> &
        Pick<GuardedCallbackResultStore, 'databaseTime' | 'getRunDetail'> &
        Pick<RunReadStore, 'listDeploymentRuns'>
    clock: Clock
    ids: IdGenerator
    log?: { error(message: string): void }
    /** GRANT_TRUST_PROXY's address of the caller, kept with each event. */
    clientIp: ClientIp
    onEvent?: (event: RunAuditEvent) => void
}

const uuid = z.string().transform((value, ctx) => {
    const id = cursorUuid(value)
    if (id) return id
    ctx.addIssue({ code: 'custom', message: 'Send a UUID.' })
    return z.NEVER
})

const inputValue = z.union([z.string(), z.number(), z.boolean(), z.array(z.string()).max(100), z.null()])

const bodySchema = z.strictObject({
    releaseId: uuid,
    releaseRevision: z.int().min(1),
    actionId: slug,
    environmentId: slug.nullable().default(null),
    rev: uuid,
    inputs: z.record(z.string().max(200), inputValue).default({}),
    reason: z
        .string()
        .trim()
        .max(1000)
        .refine((value) => !UNSTORABLE.test(value), 'Send valid text.')
        .optional()
})

const UNVERIFIED = said('run.snapshot_unavailable.configuration', {
    title: 'Could not verify the published configuration',
    detail: 'Try again with the same idempotency key and request body.'
})
const INTEGRITY = said('run.invalid_config.integrity', {
    title: 'Published configuration integrity could not be verified',
    detail: 'Ask a Grant administrator to check the stored revision before running this action.'
})

const UNDO_MS = 5000
const MIN_REASON = 10
/** Room for what redaction adds to a reason of 1,000 characters, so that nothing is cut. */
const MAX_STORED_REASON = 2000
/**
 * How often one request is judged, in all, while what it was judged from changes before the write: its
 * calendar window closes, or a run of the release starts or ends where a condition reads that.
 */
const MAX_ADMISSIONS = 3
/** A judgement that no longer held at its write, so that nothing was stored. */
const JUDGE_AGAIN = 'judge_again'
/** How often one judged run is written, in all, while the store finds something busy. */
const MAX_BUSY_WRITES = 3
type RunContext = Context<{ Variables: { access: OrgAccess } }>
const keyUsed: Problem = {
    status: 422,
    code: 'idempotency.mismatch',
    ...said('idempotency.mismatch.run', {
        title: 'Idempotency key already used',
        detail: 'Retry the original request unchanged, or use a new Idempotency-Key for a different run.'
    })
}

/** A rule's reason as a refusal carries it, with the id where the words are Grant's. */
const ruleSaid = ({ ruleId, reason, words }: { ruleId: string; reason: string; words?: Words }) => ({
    ruleId,
    reason,
    ...(words && { words })
})

function replay(c: Context, existing: RunRow, expected: string | null | undefined, hash: string) {
    return expected === hash ? c.json({ run: runView(existing) }) : problem(c, keyUsed)
}

/**
 * `access_busy` means that neither the run, its event nor its jobs were committed, so the very same write
 * is sent again after a short, uneven pause: a lock can be refused at once, and writes that met should not
 * meet again. The write itself checks what was judged. One that throws may have committed, and is not sent
 * again. Stops when the request is aborted.
 */
async function writeUnlessBusy(write: () => ReturnType<RunStore['createRun']>, signal: AbortSignal) {
    for (let attempt = 1; ; attempt++) {
        const result = await write()
        if (attempt === MAX_BUSY_WRITES || result.created || result.reason !== 'access_busy') return result
        try {
            await sleep(50 + Math.random() * 100, undefined, { signal })
        } catch {
            return result
        }
    }
}

const sessionChanged: Problem = {
    status: 409,
    code: 'auth.session_changed',
    ...said('auth.session_changed.start', {
        title: 'The current session changed',
        detail: 'Sign in again or reopen the project in your current organization, then retry with the same idempotency key.'
    })
}

const stale = (c: Context) =>
    problem(c, {
        status: 409,
        code: 'run.stale_revision',
        ...said('run.stale_revision.start', {
            title: 'Release or configuration changed',
            detail: 'Reload the release and its published configuration before starting a run.'
        })
    })

export function runStartRoutes({ auth, store, clock, ids, log, clientIp, onEvent }: RunStartOptions) {
    const app = new Hono<{ Variables: { access: OrgAccess } }>()
    const runRate = rateLimit({ max: 30, windowMs: 60_000, clock })
    const limit = bodyLimit({
        maxSize: 64 * 1024,
        onError: (c) =>
            problem(c, {
                status: 413,
                code: 'request.too_large',
                ...said('request.too_large.run', {
                    title: 'Run request too large',
                    detail: 'Send no more than 64 KB of run inputs and metadata.'
                })
            })
    })

    /** Judge the request again from the start while what each judgement read changes before its write. */
    const retried =
        (admit: (c: RunContext, last: boolean) => Promise<Response | typeof JUDGE_AGAIN>) =>
        async (c: RunContext) => {
            const first = c.get('access')
            for (let attempt = 1; ; attempt++) {
                const answer = await admit(c, attempt === MAX_ADMISSIONS)
                if (answer !== JUDGE_AGAIN) return answer
                let renewed: Awaited<ReturnType<typeof recheckAccess>>
                try {
                    renewed = await recheckAccess(c, auth, first, sessionChanged)
                } catch {
                    log?.error('access recheck for run admission failed')
                    return problem(
                        c,
                        {
                            status: 503,
                            code: 'run.snapshot_unavailable',
                            ...said('run.snapshot_unavailable.access', {
                                title: 'Could not check your access again',
                                detail: 'This attempt created no run. Send the same request with the same idempotency key again: it returns the run if there is one.'
                            })
                        },
                        { 'retry-after': '1' }
                    )
                }
                if (!renewed.ok) return renewed.response
                c.set('access', renewed.access)
            }
        }

    app.post('/', describe(api.startRun, bodySchema))
    app.post(
        '/',
        async (c, next) => {
            const allowed = await orgAccess(c, auth)
            if (!allowed.ok) return allowed.response
            if (!runRate.take(allowed.access.session.user.id)) {
                return problem(
                    c,
                    {
                        status: 429,
                        code: 'rate_limited',
                        ...said('rate_limited.run_requests', {
                            title: 'Too many run requests',
                            detail: 'You can send up to 30 run requests per minute. Wait a minute, then retry with the same idempotency key.'
                        })
                    },
                    { 'retry-after': '60' }
                )
            }
            c.set('access', allowed.access)
            await next()
        },
        limit,
        accessOnceSent(auth, sessionChanged),
        retried(async (c, last) => {
            const access = c.get('access')
            const body = await readBody(c, bodySchema)
            if (!body.ok)
                return problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    title: 'Invalid run request',
                    detail: 'Send releaseId, releaseRevision (from the release), actionId and rev (the published configuration ID), plus the environmentId and inputs the action requires.',
                    errors: body.issues
                })
            const key = cursorUuid(c.req.header('Idempotency-Key'))
            if (!key)
                return problem(c, {
                    status: 400,
                    code: 'run.idempotency_key_required',
                    title: 'A UUID idempotency key is required',
                    detail: 'Set Idempotency-Key to a new UUID for this action press. Keep it unchanged when retrying the same request.'
                })

            const request = body.value
            const scope = { orgId: access.orgId }
            const user = access.session.user
            const actorId = `user:${user.id}`
            const requestKey = `${actorId}:${key}`
            const hash = createHash('sha256').update(canonicalJson(request)).digest('hex')
            const replayUnavailable = () =>
                problem(c, {
                    status: 503,
                    code: 'run.replay_unavailable',
                    ...said('run.replay_unavailable.existing', {
                        title: 'Could not check the existing run',
                        detail: 'Try again with the same idempotency key and request body.',
                        hint: 'If this persists, sign in again and reopen the original release before retrying.'
                    })
                })
            let repeated: Awaited<ReturnType<RunStore['findRunRequest']>>
            try {
                repeated = await store.findRunRequest(scope, requestKey)
            } catch {
                log?.error('initial run idempotency lookup failed')
                return replayUnavailable()
            }
            if (repeated && repeated.requestHash !== hash)
                return replay(c, repeated.run, repeated.requestHash, hash)

            let release: Awaited<ReturnType<ReleaseStore['getRelease']>>
            let project: Awaited<ReturnType<ConfigStore['getProject']>>
            try {
                release = await store.getRelease(scope, request.releaseId)
                project = release ? await store.getProject(release.projectId) : undefined
            } catch {
                log?.error('initial release or project read for run admission failed')
                return problem(c, {
                    status: 503,
                    code: 'run.snapshot_unavailable',
                    ...said('run.snapshot_unavailable.release', {
                        title: 'Could not load the release and project',
                        detail: 'Try again with the same idempotency key and request body.'
                    })
                })
            }
            if (!release || !project || project.orgId !== scope.orgId)
                return problem(c, {
                    status: 404,
                    code: 'not_found',
                    ...said('not_found.release_to_run', {
                        title: 'Release not found',
                        detail: 'Choose a release in your current organization.'
                    })
                })
            const readRequester = async () => {
                try {
                    const [current] = await store.listApprovalCandidates(
                        scope,
                        project.id,
                        clock.now(),
                        user.id
                    )
                    if (current?.userId === user.id) {
                        if (current.verifiedEmail !== null && typeof current.verifiedEmail !== 'string')
                            throw new Error('Invalid verified email evidence')
                        const held = liveRoles(current, clock.now())
                        const permissions = permissionsOfOrgRole(current.orgRole)
                        if (
                            permissions.has('action.run') ||
                            permissionsOfProjectRoles(held).has('action.run')
                        )
                            return { ok: true as const, current, held, permissions }
                    }
                } catch {
                    log?.error('live project access read for run admission failed')
                    return {
                        ok: false as const,
                        response: problem(c, {
                            status: 503,
                            code: 'run.access_unavailable',
                            ...said('run.access_unavailable.check', {
                                title: 'Could not check project access',
                                detail: 'Try again with the same idempotency key and request body.'
                            })
                        })
                    }
                }
                return {
                    ok: false as const,
                    response: forbidden(c, 'action.run', NEEDS_ACTION_RUN.detail, NEEDS_ACTION_RUN.words)
                }
            }
            const requester = await readRequester()
            if (!requester.ok) return requester.response
            const { current, held, permissions } = requester
            const roles = projectRolesOf(held, permissions.has('org.manage'))
            const checkReplayAccess = async () => {
                const renewed = await recheckAccess(c, auth, access, sessionChanged)
                if (!renewed.ok) return renewed
                const next = renewed.access.session
                const until = sessionValidUntil(next, false)
                if (until === undefined || !(clock.now().getTime() < until))
                    return { ok: false as const, response: problem(c, sessionChanged) }
                const read = await readRequester()
                return read.ok ? { ...read, next, until } : read
            }
            /** A replay confirms a start that was stored: record it if the first answer never got to. */
            const toldReplay = async (runId: string) => {
                if (!onEvent) return
                try {
                    const event = await runAuditEvent(store, {
                        type: 'run.started',
                        orgId: scope.orgId,
                        actor: actorId,
                        runId,
                        ...callerOf(c, clientIp)
                    })
                    if (event) onEvent(event)
                } catch {
                    log?.error('could not read a replayed run for its audit event')
                }
            }
            const checkReplay = async (run: RunRow, requestHash: string | null | undefined) => {
                if (requestHash !== hash) return replay(c, run, requestHash, hash)
                const target = { projectId: project.id, releaseId: release.id }
                const readAuthorizedRun = async () => {
                    const checked = await checkReplayAccess()
                    if (!checked.ok) return { response: checked.response }
                    const sessionEvidence = (evidence: typeof checked) => ({
                        sessionId: evidence.next.session.id,
                        userId: user.id,
                        createdAt: new Date(evidence.next.session.createdAt),
                        validUntil: evidence.until
                    })
                    const accessEvidence = (evidence: typeof checked, at: Date) => ({
                        userId: user.id,
                        orgRole: evidence.current.orgRole,
                        verifiedEmail: evidence.current.verifiedEmail,
                        roles: liveRoles(evidence.current, at)
                    })
                    const readScoped = (evidence: typeof checked, at: Date) =>
                        store.findRunRequest(scope, requestKey, {
                            ...target,
                            access: {
                                ...accessEvidence(evidence, at),
                                roleExpiries: evidence.current.roleExpiries,
                                at,
                                session: sessionEvidence(evidence)
                            }
                        })
                    const matches = (stored: Awaited<ReturnType<typeof readScoped>>) =>
                        stored?.run.id === run.id &&
                        stored.run.actorId === actorId &&
                        stored.requestHash === hash
                    const initial = await readScoped(checked, clock.now())
                    if (!matches(initial)) return { response: replayUnavailable() }
                    // Recheck authentication after the initial I/O, then bind the response to a single
                    // snapshot of the session, permissions, ownership and current run state.
                    const latest = await checkReplayAccess()
                    if (!latest.ok) return { response: latest.response }
                    const checkedAt = clock.now()
                    if (!(checkedAt.getTime() < latest.until)) return { response: problem(c, sessionChanged) }
                    const stored = await readScoped(latest, checkedAt)
                    if (!stored || !matches(stored)) return { response: replayUnavailable() }
                    const now = clock.now()
                    if (!(now.getTime() < latest.until)) return { response: problem(c, sessionChanged) }
                    const observedAccess = accessEvidence(latest, now)
                    const qualifyingRoles = latest.permissions.has('action.run')
                        ? null
                        : observedAccess.roles.filter((role) =>
                              permissionsOfProjectRoles([role]).has('action.run')
                          )
                    if (qualifyingRoles?.length === 0)
                        return {
                            response: forbidden(
                                c,
                                'action.run',
                                NEEDS_ACTION_RUN.detail,
                                NEEDS_ACTION_RUN.words
                            )
                        }
                    const expiry: EvaluatedReplayExpiry = {
                        ...target,
                        runId: stored.run.id,
                        runVersion: stored.run.version,
                        requestKey,
                        requestHash: hash,
                        session: sessionEvidence(latest),
                        qualifyingRoles,
                        access: observedAccess
                    }
                    return { run: stored.run, now, approvalDueAt: stored.approvalDueAt, expiry }
                }
                try {
                    // Preserve the clock used to create the approval deadline. The writer validates live
                    // session and project access against its own clock, then we recheck the run to reply.
                    for (let attempt = 0; attempt < 3; attempt++) {
                        const existing = await readAuthorizedRun()
                        if (!existing.run) return existing.response
                        const { approvalDueAt, now } = existing
                        if (existing.run.status !== 'awaiting_approval' || approvalDueAt === null) {
                            await toldReplay(existing.run.id)
                            return c.json({ run: runView(existing.run) })
                        }
                        if (approvalDueAt === undefined || Number.isNaN(approvalDueAt)) break
                        const due =
                            typeof approvalDueAt === 'string'
                                ? approvalDueAt <= now.toISOString()
                                : approvalDueAt <= now.getTime()
                        if (!due) {
                            await toldReplay(existing.run.id)
                            return c.json({ run: runView(existing.run) })
                        }
                        if (attempt === 2) break
                        try {
                            await store.expireRunApprovalForReplay(scope, existing.expiry, now)
                        } catch {
                            log?.error('could not confirm replay approval expiry')
                            const refreshed = await readAuthorizedRun()
                            if (!refreshed.run) return refreshed.response
                            if (refreshed.run.status !== 'awaiting_approval') {
                                await toldReplay(refreshed.run.id)
                                return c.json({ run: runView(refreshed.run) })
                            }
                            return replayUnavailable()
                        }
                    }
                    return problem(c, {
                        status: 503,
                        code: 'run.replay_unavailable',
                        ...said('run.replay_unavailable.approval', {
                            title: 'Could not refresh the pending approval',
                            detail: 'Retry the same request. If the approval remains pending, check that the approval sweep is running.'
                        })
                    })
                } catch {
                    log?.error('authorized run replay read failed')
                    return replayUnavailable()
                }
            }
            if (repeated) return checkReplay(repeated.run, repeated.requestHash)

            // The first lookup can miss a concurrent winner.
            const refuseUnlessReplayed = async (refuse: () => Response | Promise<Response>) => {
                let accepted: Awaited<ReturnType<RunStore['findRunRequest']>>
                try {
                    accepted = await store.findRunRequest(scope, requestKey)
                } catch {
                    return replayUnavailable()
                }
                return accepted ? checkReplay(accepted.run, accepted.requestHash) : refuse()
            }
            const refuse = (description: Parameters<typeof problem>[1]) =>
                refuseUnlessReplayed(() => problem(c, description))
            // Above what follows, which would call an archived project's run out of date or not allowed.
            if (project.archived) {
                return refuse({
                    status: 409,
                    code: 'project.archived',
                    ...said('project.archived.run', {
                        params: { slug: project.slug },
                        title: 'Project archived',
                        detail: `Project ${project.slug} is archived, so nothing can be run in it. Restore it first.`
                    })
                })
            }
            if (release.revision !== request.releaseRevision) return refuseUnlessReplayed(() => stale(c))
            // The project was first read before checking access. A publish could have completed since then.
            if (project.publishedRevisionId !== request.rev) {
                let latest: Awaited<ReturnType<ConfigStore['getProject']>>
                try {
                    latest = await store.getProject(project.id)
                } catch {
                    return refuse({
                        status: 503,
                        code: 'run.snapshot_unavailable',
                        ...UNVERIFIED
                    })
                }
                if (latest?.orgId !== scope.orgId || latest.publishedRevisionId !== request.rev)
                    return refuseUnlessReplayed(() => stale(c))
            }
            const revisionId = request.rev
            const revisionScope = { orgId: scope.orgId, projectId: project.id, exactId: true }
            const publishedPointerState = async () => {
                try {
                    const latest = await store.getProject(project.id)
                    return latest?.orgId === scope.orgId && latest.publishedRevisionId === revisionId
                        ? 'current'
                        : 'stale'
                } catch {
                    return 'unavailable'
                }
            }
            const invalidRevision = async (answer: { title: string; detail: string; words: Words }) => {
                const pointer = await publishedPointerState()
                if (pointer === 'stale') return refuseUnlessReplayed(() => stale(c))
                if (pointer === 'unavailable')
                    return refuse({
                        status: 503,
                        code: 'run.snapshot_unavailable',
                        ...UNVERIFIED
                    })
                return refuse({ status: 409, code: 'run.invalid_config', ...answer })
            }
            let scopedRevision: Awaited<ReturnType<ConfigStore['getRevision']>>
            try {
                scopedRevision = await store.getRevision(revisionId, revisionScope)
            } catch {
                if ((await publishedPointerState()) === 'stale') return refuseUnlessReplayed(() => stale(c))
                log?.error('scoped published configuration read for run admission failed')
                return refuse({
                    status: 503,
                    code: 'run.snapshot_unavailable',
                    ...UNVERIFIED
                })
            }
            if (
                !scopedRevision ||
                scopedRevision.id !== revisionId ||
                scopedRevision.projectId !== project.id
            )
                return invalidRevision(
                    said('run.invalid_config.ownership', {
                        title: 'Published revision does not match this project',
                        detail: 'Ask a Grant administrator to check the published revision and its project ownership.'
                    })
                )
            if (scopedRevision.status !== 'published')
                return invalidRevision(
                    said('run.invalid_config.not_published', {
                        title: 'The current revision is not published',
                        detail: 'Ask a Grant administrator to check the project’s published revision before retrying.'
                    })
                )
            const { config } = parseConfig(scopedRevision.document)
            if (!config)
                return refuse({
                    status: 409,
                    code: 'run.invalid_config',
                    ...said('run.invalid_config.published', {
                        title: 'Published configuration is invalid',
                        detail: 'Ask a project builder to fix and publish the configuration before running an action.'
                    })
                })
            const configDocumentHash = scopedRevision.documentHash
            if (!configDocumentHash || !matchesRevisionHash(scopedRevision))
                return refuse({
                    status: 409,
                    code: 'run.invalid_config',
                    ...INTEGRITY
                })
            const action = config.actions.find((item) => item.id === request.actionId)
            const environment = config.environments.find((env) => env.id === request.environmentId) ?? null
            if (!action || (request.environmentId !== null && !environment))
                return refuse({
                    status: 404,
                    code: 'not_found',
                    ...said('not_found.action_or_environment', {
                        title: 'Action or environment not found',
                        detail: 'Choose an action and environment from the current published configuration.'
                    })
                })
            if (!inRunList(action, roles, current.verifiedEmail)) {
                const allow = action.guards.run

                return refuse({
                    status: 403,
                    code: 'run.not_in_run_list',
                    ...said('run.not_in_run_list', {
                        title: 'Not on the action’s run list',
                        detail: 'Ask a project admin to allow your role or verified email in the action’s run guard. Team-only guards are not supported yet.'
                    }),
                    // Nobody is on such a list, whatever their role or email: the confirm page says so.
                    ...(namesTeamsOnly(allow) && { teamsOnly: true })
                })
            }
            const unavailableAction = (
                reason: 'AVAILABILITY' | 'VISIBLE_WHEN',
                failed: {
                    expressionError?: string
                    detail?: typeof TOO_MUCH_TOGETHER
                    tooLarge?: TooLarge
                } = {}
            ) =>
                refuse({
                    status: 409,
                    code: 'run.unavailable',
                    ...unavailable(failed),
                    reason
                })
            const judgedTooOften = () =>
                refuseUnlessReplayed(() =>
                    problem(
                        c,
                        {
                            status: 503,
                            code: 'run.snapshot_unavailable',
                            ...said('run.snapshot_unavailable.judging', {
                                title: 'Could not finish judging this run',
                                detail: 'This attempt created no run. Send the same request with the same idempotency key again.'
                            })
                        },
                        { 'retry-after': '1' }
                    )
                )
            if (!matchesActionTarget(action, release.releaseTypeId, release.status, environment?.id ?? null))
                return unavailableAction('AVAILABILITY')
            // Where the release is deployed, as its runs say: conditions read it.
            let deploymentRuns: DeploymentRun[]
            try {
                deploymentRuns = await store.listDeploymentRuns(scope, project.id, [release.id])
            } catch {
                log?.error('deployment read for run admission failed')
                return refuse({
                    status: 503,
                    code: 'run.snapshot_unavailable',
                    ...said('run.snapshot_unavailable.runs_read', {
                        title: 'Could not read the runs of the release',
                        detail: 'Try again with the same idempotency key and request body.'
                    })
                })
            }
            let candidates: Awaited<ReturnType<ProjectRoleStore['listApprovalCandidates']>> | null | undefined
            let refreshedCandidates = false
            const governed = hasCalendarPolicy(environment)
            const stepUp = needsStepUp(action, environment)
            // The passes below ask the conditions again, as what they read may have changed. Each pass is a unit
            // of work of its own, and they take two of those at the most between them. A start that is judged
            // from the beginning again (retried) has them anew.
            let spare: number | undefined
            // Re-evaluate time-sensitive validation after the candidate query, without an unbounded retry.
            for (;;) {
                // The store holds the write to the calendar's window, and to the end of step-up freshness, by
                // the database's own clock, so that clock judges both. All else stays on the app's clock.
                let storeTime: Date
                try {
                    storeTime = governed || stepUp ? await store.databaseTime() : clock.now()
                } catch {
                    log?.error('database time read for run admission failed')
                    return refuse({
                        status: 503,
                        code: 'run.snapshot_unavailable',
                        ...said('run.snapshot_unavailable.clock', {
                            title: 'Could not read the database time',
                            detail: 'Try again with the same idempotency key and request body.'
                        })
                    })
                }
                const calendar = calendarAt(environment, storeTime, config.project.timezone)
                // visibleWhen and rules would have no facts to read, so this comes before them.
                if (calendar.kind === 'unavailable')
                    return refuse({
                        status: 409,
                        code: 'run.policy_unavailable',
                        ...said('run.policy_unavailable.ask', {
                            title: 'Calendar policy could not be evaluated',
                            detail: 'Ask a Grant administrator to check the calendar of the environment, then try again.'
                        })
                    })
                const now = clock.now()
                const context = runRuleContext({
                    release,
                    config,
                    project,
                    environment,
                    calendar: calendar.state,
                    now,
                    deploymentRuns
                })
                // What the action's condition, the rules and the inputs' conditions may take together.
                const work = newWorkBudget()
                const whole = work.left
                spare ??= 2 * whole
                const had = Math.min(whole, spare)
                work.left = had
                // A pass that found no room only because those before it took it says nothing of the action.
                const starved = () => work.left < 0 && had < whole
                const available = actionAvailability(action, context, { work })
                if (starved()) return judgedTooOften()
                if (!available.visible) return unavailableAction(available.reason, available)
                const effects = ruleEffectsFor(
                    evaluateActionRules(config.rules, context, { work }),
                    action.id
                )
                if (starved()) return judgedTooOften()
                // With a value too large to read, every rule fails alike: the release is what to look at.
                const tooLarge = effects.reasons.find((applied) => applied.tooLarge)?.tooLarge
                if (blockedByRules(effects))
                    return refuse({
                        status: 409,
                        code: 'run.rule_blocked',
                        ...(tooLarge
                            ? said(
                                  `run.rule_blocked.${tooLarge.advice ? 'too_large_release' : 'too_large_given'}`,
                                  {
                                      params: { field: tooLarge.field },
                                      title: 'A project rule blocks this action',
                                      detail: tooLargeSaid(tooLarge)
                                  }
                              )
                            : said('run.rule_blocked.ask', {
                                  title: 'A project rule blocks this action',
                                  detail: 'Choose another action, or ask a project builder to review the matching rules.'
                              })),
                        reasons: effects.reasons.map(ruleSaid)
                    })
                // Policies come before approvals, confirmation and step-up (12 §13.2), so that nobody
                // answers those for nothing.
                const hold = calendarHold(calendar.state)
                if (hold)
                    return refuse(
                        freezeRefusal(
                            hold,
                            hold.ends
                                ? said('run.freeze_active.start_frozen', {
                                      title: hold.title,
                                      detail: 'Start the run again after the freeze ends. Grant cannot override a freeze yet.'
                                  })
                                : said('run.freeze_active.start_outside_hours', {
                                      title: hold.title,
                                      detail: 'Start the run again during the business hours of the environment. Grant cannot override them yet.'
                                  })
                        )
                    )
                const protectedEnvironment = environment?.protected === true
                const { confirm: asked, reasonRequired } = confirmationOf(
                    action,
                    environment,
                    effects,
                    release.tag
                )
                const typed = asked?.kind === 'typed' ? asked : undefined
                const confirm = c.req.header('X-Grant-Confirm')?.trim()
                // JSON string encoding also permits a non-ASCII environment name in an HTTP header.
                if (
                    typed
                        ? confirm !== typed.expected && confirm !== typed.headerValue
                        : asked && confirm !== 'yes'
                ) {
                    const title = 'Confirmation required'
                    const how = typed
                        ? said('run.confirm_required.typed', {
                              title,
                              detail: 'Confirm by typing the value shown and sending it in X-Grant-Confirm.'
                          })
                        : said('run.confirm_required.yes', {
                              title,
                              detail: 'Confirm the action and send X-Grant-Confirm: yes.'
                          })

                    return refuse({
                        status: 428,
                        code: 'run.confirm_required',
                        ...how,
                        ...(typed && { expected: typed.expected, headerValue: typed.headerValue }),
                        ...(effects.visibility === 'warned' && {
                            warnings: effects.reasons
                                .filter(({ outcomes }) => outcomes.warn.includes(action.id))
                                .map(ruleSaid)
                        })
                    })
                }
                const freshUntil = stepUp ? (sessionValidUntil(access.session, true) as number) : null
                if (
                    freshUntil !== null &&
                    !(isFresh(access.session, now) && storeTime.getTime() < freshUntil)
                ) {
                    // Asked only for a run not already accepted: asking logs a refusal.
                    return refuseUnlessReplayed(async () => {
                        const then = 'send the request again with the same idempotency key'
                        try {
                            const refusal = await stepUpRefusal(auth, user.id, 'Running this action', then)

                            return problem(c, wordedStepUp(refusal, 'start'))
                        } catch {
                            log?.error('could not read what a step-up lacks for run admission')
                            return problem(
                                c,
                                {
                                    status: 503,
                                    code: 'run.snapshot_unavailable',
                                    ...said('run.snapshot_unavailable.passkey', {
                                        title: 'Could not check your passkey',
                                        detail: 'This attempt created no run. Send the same request with the same idempotency key again.'
                                    })
                                },
                                { 'retry-after': '1' }
                            )
                        }
                    })
                }
                if (reasonRequired && [...(request.reason ?? '')].length < MIN_REASON) {
                    return refuse({
                        status: 422,
                        code: 'validation.failed',
                        ...said('validation.failed.reason', {
                            params: { min: MIN_REASON },
                            title: 'A reason is required',
                            detail: `Enter a reason of at least ${MIN_REASON} characters before running this action.`
                        })
                    })
                }
                const given = {
                    ...context,
                    action: {
                        id: action.id,
                        label: action.label,
                        style: action.style,
                        executorKind: action.executor.kind
                    },
                    actor: {
                        id: user.id,
                        email: current.verifiedEmail,
                        name: user.name,
                        orgRole:
                            ORG_ROLES.find((role) =>
                                current.orgRole.split(',').some((held) => held.trim() === role)
                            ) ?? null,
                        roles,
                        groups: [],
                        source: 'web'
                    }
                }
                const inputs = validateRunInputs(action.inputs, request.inputs, given, work)
                if (starved()) return judgedTooOften()
                if (!inputs.ok)
                    return refuse({
                        status: 422,
                        code: 'validation.failed',
                        ...(inputs.untold
                            ? said('validation.failed.inputs_untold', {
                                  title: 'Invalid run inputs',
                                  detail: 'Whether a listed input is shown cannot be told for this run. Each one says why.'
                              })
                            : said('validation.failed.inputs', {
                                  title: 'Invalid run inputs',
                                  detail: 'Correct the listed inputs and retry.'
                              })),
                        errors: inputs.issues
                    })

                spare -= had - work.left

                const { required: approvalsRequired, expiresAt } = runApprovalPolicy(
                    action,
                    environment,
                    asksApproval(effects, calendar.state),
                    now
                )
                if (approvalsRequired > 0) {
                    // A feasibility check, not an approval snapshot. Decision handling must check live access again.
                    if (candidates === undefined) {
                        try {
                            candidates = await store.listApprovalCandidates(scope, project.id, clock.now())
                        } catch {
                            candidates = null
                        }
                        const live = await readRequester()
                        if (!live.ok) return live.response
                        try {
                            const current = await store.getProject(project.id)
                            if (current?.orgId !== scope.orgId || current.publishedRevisionId !== revisionId)
                                return refuseUnlessReplayed(() => stale(c))
                            const currentRevision = await store.getRevision(revisionId, revisionScope)
                            if (
                                currentRevision?.id !== revisionId ||
                                currentRevision.projectId !== project.id ||
                                currentRevision.status !== 'published' ||
                                currentRevision.documentHash !== scopedRevision.documentHash ||
                                !parseConfig(currentRevision.document).config ||
                                !matchesRevisionHash(currentRevision)
                            )
                                return invalidRevision(INTEGRITY)
                            const currentRelease = await store.getReleaseSummary(scope, release.id)
                            if (currentRelease?.rowVersion !== release.rowVersion)
                                return refuseUnlessReplayed(() => stale(c))
                        } catch {
                            if ((await publishedPointerState()) === 'stale')
                                return refuseUnlessReplayed(() => stale(c))
                            return refuse({
                                status: 503,
                                code: 'run.snapshot_unavailable',
                                ...said('run.snapshot_unavailable.recheck', {
                                    title: 'Could not recheck the release and configuration',
                                    detail: 'Try again with the same idempotency key and request body.'
                                })
                            })
                        }
                        continue
                    }
                    if (candidates === null)
                        return refuse({
                            status: 503,
                            code: 'run.approvers_unavailable',
                            ...said('run.approvers_unavailable', {
                                title: 'Could not check eligible approvers',
                                detail: 'Try again with the same idempotency key and request body.'
                            })
                        })
                    let eligible = 0
                    let expiredBinding = false
                    for (const candidate of candidates) {
                        // Not one to wait for: an id Grant cannot use never records an approval.
                        if (!usableAccountId(candidate.userId)) continue
                        const roles = liveRoles(candidate, now)
                        expiredBinding ||= roles.length < candidate.projectRoles.length
                        if (
                            isRunApproverEligible(action, environment, actorId, {
                                ...candidate,
                                projectRoles: roles
                            })
                        )
                            eligible++
                        if (eligible >= approvalsRequired) break
                    }
                    if (eligible < approvalsRequired) {
                        if (expiredBinding && !refreshedCandidates) {
                            refreshedCandidates = true
                            candidates = undefined
                            continue
                        }
                        return refuse({
                            status: 409,
                            code: 'run.no_eligible_approver',
                            ...said('run.no_eligible_approver', {
                                title: 'Not enough eligible approvers',
                                detail: 'Ask a project admin to allow enough eligible members by role or verified email, then try again. Teams are not supported for approvals yet.'
                            })
                        })
                    }
                }
                // The write finds this session live again, by the database's clock and before this bound: for
                // a run that needed step-up, the end of its freshness.
                const validUntil = sessionValidUntil(access.session, stepUp)
                if (validUntil === undefined || !(storeTime.getTime() < validUntil))
                    return problem(c, sessionChanged)
                const id = ids.next()
                const runAt = approvalsRequired
                    ? null
                    : new Date(now.getTime() + (protectedEnvironment ? 0 : UNDO_MS))
                const jobs: NewJob[] = runAt
                    ? [
                          {
                              id: ids.next(),
                              orgId: scope.orgId,
                              type: 'run.dispatch',
                              payload: { runId: id },
                              runAt,
                              priority: 10,
                              dedupeKey: runJobKey(id, 'dispatch')
                          }
                      ]
                    : []
                const target = {
                    projectId: project.id,
                    releaseId: release.id,
                    actionId: action.id,
                    environmentId: environment?.id ?? null
                }
                const storedReason = request.reason ? storedText(request.reason, MAX_STORED_REASON) : null
                const newRun: Parameters<RunStore['createRun']>[0] = {
                    ...scope,
                    ...target,
                    ...runLocks(action.lock, target),
                    id,
                    actorId,
                    source: 'web',
                    now,
                    status: approvalsRequired ? 'awaiting_approval' : 'queued',
                    idempotencyKey: requestKey,
                    admission: {
                        configRevisionId: revisionId,
                        configDocumentHash,
                        releaseRevision: release.revision,
                        releaseRowVersion: release.rowVersion,
                        releaseSnapshot: runReleaseSnapshot(
                            release,
                            config.releaseTypes.find((type) => type.id === release.releaseTypeId)
                        ),
                        projectAccess: {
                            userId: user.id,
                            orgRole: current.orgRole,
                            verifiedEmail: current.verifiedEmail,
                            roles: held
                        },
                        session: {
                            sessionId: access.session.session.id,
                            userId: user.id,
                            createdAt: access.session.session.createdAt,
                            validUntil
                        },
                        ...(readsDeployments(config, action) && {
                            deploymentRuns: deploymentRuns.map(({ number, status }) => ({ number, status }))
                        }),
                        clock,
                        inputs: inputs.inputs,
                        // Free text is where a token gets pasted by mistake, and the reason reaches the
                        // workflow and chat cards. Replays still match: their hash is of the request.
                        reason: storedReason,
                        approvalsRequired,
                        expiresAt,
                        queuedAt: runAt ? now : null,
                        dispatchAt: runAt,
                        requestHash: hash,
                        rerun: action.rerun,
                        // Without a calendar policy nothing judged here ends with the minute.
                        timeWindow: governed ? timeWindowOf(calendar.state) : undefined
                    }
                }
                let created: Awaited<ReturnType<RunStore['createRun']>>
                try {
                    created = await writeUnlessBusy(() => store.createRun(newRun, jobs), c.req.raw.signal)
                } catch (error) {
                    if (error instanceof RunIdUnusableError) {
                        log?.error('cannot start a run: an account id is not as Grant writes ids')
                        return problem(
                            c,
                            unusableId(
                                'run.unusable_id.start',
                                'Until then, someone else who may run this action can start the run.'
                            )
                        )
                    }
                    log?.error('could not confirm run admission write outcome')
                    return problem(c, {
                        status: 503,
                        code: 'run.write_unconfirmed',
                        ...said('run.write_unconfirmed', {
                            title: 'Could not confirm the run request',
                            detail: 'The run may already exist. Try again with the same idempotency key and request body.'
                        })
                    })
                }

                if (created.created) {
                    const caller = callerOf(c, clientIp)
                    const event = {
                        orgId: scope.orgId,
                        actor: actorId,
                        runId: created.run.id,
                        projectId: project.id,
                        actionId: action.id,
                        environmentId: environment?.id ?? null,
                        number: created.run.number,
                        releaseTag: release.tag,
                        ...(storedReason !== null && { reason: storedReason }),
                        at: now,
                        ...caller
                    }
                    onEvent?.({ type: 'run.started', ...event })
                    if (effects.visibility === 'warned') {
                        onEvent?.({
                            type: 'run.warning_acknowledged',
                            ...event,
                            ruleIds: effects.reasons
                                .filter(({ outcomes }) => outcomes.warn.includes(action.id))
                                .map(({ ruleId }) => ruleId)
                        })
                    }
                    return c.json({ run: runView(created.run) }, 201)
                }
                if (created.reason === 'session_changed')
                    return (await clockSkewAnswer(c, store, access.session)) ?? problem(c, sessionChanged)
                if (created.reason === 'key_conflict') return problem(c, keyUsed)
                if (created.reason === 'stale') return refuseUnlessReplayed(() => stale(c))
                if (created.reason === 'deployments_changed') {
                    if (!last) return JUDGE_AGAIN

                    return refuseUnlessReplayed(() =>
                        problem(
                            c,
                            {
                                status: 503,
                                code: 'run.snapshot_unavailable',
                                ...said('run.snapshot_unavailable.runs_changing', {
                                    title: 'The release’s runs kept changing',
                                    detail: 'This attempt created no run: runs of this release started or ended while it was judged. Wait a moment, then send the same request with the same idempotency key again.'
                                })
                            },
                            { 'retry-after': '1' }
                        )
                    )
                }
                if (created.reason === 'revision_busy')
                    return refuse({
                        status: 503,
                        code: 'run.snapshot_unavailable',
                        ...said('run.snapshot_unavailable.busy', {
                            title: 'The published configuration is busy',
                            detail: 'Try again with the same idempotency key and request body.'
                        })
                    })
                // The write waits only briefly for a lock, another writer of this project's runs included.
                if (created.reason === 'access_busy')
                    return refuseUnlessReplayed(() =>
                        problem(
                            c,
                            {
                                status: 503,
                                code: 'run.access_unavailable',
                                ...said('run.access_unavailable.save', {
                                    title: 'Could not save the run just now',
                                    detail: 'This attempt created no run, because the project, your account or the database was busy. Wait a moment, then send the same request with the same idempotency key again.'
                                })
                            },
                            { 'retry-after': '1' }
                        )
                    )
                if (created.reason === 'access_changed')
                    return refuse({
                        status: 403,
                        code: 'run.access_changed',
                        ...said('run.access_changed', {
                            title: 'Project access changed',
                            detail: 'Reload the release and check your project roles and verified email before trying again.'
                        })
                    })
                if (created.reason === 'duplicate') return checkReplay(created.existing, created.requestHash)
                if (created.reason === 'outside_window') {
                    // Nothing was stored, and what was judged may no longer hold.
                    if (!last) return JUDGE_AGAIN
                    return refuseUnlessReplayed(() => {
                        log?.error('gave up on a run admission after its calendar window kept closing')
                        return problem(
                            c,
                            {
                                status: 503,
                                code: 'run.outside_window',
                                ...said('run.outside_window', {
                                    title: 'The run request window changed',
                                    detail: 'No run was created, because it could not be saved while its calendar check still held. Try again with the same idempotency key and request body.'
                                })
                            },
                            { 'retry-after': '1' }
                        )
                    })
                }
                if (created.reason === 'locked')
                    return refuse({
                        status: 409,
                        code: 'run.lock_conflict',
                        ...said('run.lock_conflict.request', {
                            title: 'The run request encountered a lock conflict',
                            detail: `Check the other run’s current status. If it has not been sent to your provider, ${mayCancel}. Retry with the same idempotency key and request body after the lock is free.`
                        }),
                        holder: runView(created.holder)
                    })
                if (created.reason === 'rerun')
                    return refuse({
                        status: 409,
                        code: 'run.rerun_not_allowed',
                        ...said('run.rerun_not_allowed.request', {
                            title: 'Rerun not allowed',
                            detail: 'The action’s rerun policy does not allow another run: one of this release revision and environment has already succeeded or is still active. Runs that ended without being sent to a provider do not count. Check that run or choose an eligible release revision.'
                        }),
                        blockedBy: runView(created.blocker)
                    })
                // What is left, `lock_conflict`: the holder is not one this caller may be shown.
                return problem(c, {
                    status: 409,
                    code: 'run.lock_conflict',
                    ...said('run.lock_conflict.free', {
                        title: 'The run request encountered a lock conflict',
                        detail: 'Retry with the same idempotency key and request body after the lock is free.'
                    })
                })
            }
        })
    )

    return app
}
