// SPDX-License-Identifier: Apache-2.0
// Judge a queued run again at the moment it is about to be sent (09 §8.4). It runs with the settings selected
// at admission; policy is judged from the published configuration and the live release, at the database's
// time. The caller sends only through dispatchRun with the returned claim. It is taken only while the run, its
// project, the published revision, the release and connection rows and the rerun rule are as judged, inside the
// minute the calendar answered for. It does not hold the requester's access, or what a rule or `visibleWhen` that reads
// `now` would answer later in that minute.

import {
    type Action,
    connectionRefusal,
    EXECUTOR_CAPABILITIES,
    parseConfig,
    runApprovalRequirement
} from '@grantgate/config-model'
import {
    actionAvailability,
    asksApproval,
    blockedByRules,
    type CalendarState,
    calendarAt,
    type DeploymentRun,
    type DispatchInput,
    evaluateActionRules,
    matchesActionTarget,
    newWorkBudget,
    type OrgScope,
    RETRY_CLOCK_SKEW_MS,
    type ReleaseRecord,
    readsDeployments,
    ruleEffectsFor,
    runRuleContext,
    TOO_MUCH_TOGETHER,
    type TooLarge,
    tooLargeSaid
} from '@grantgate/core'
import {
    type ConfigStore,
    type ConnectionRow,
    type ConnectionStore,
    changedRunTargets,
    type GuardedCallbackResultStore,
    type ProjectRoleStore,
    type ProjectRow,
    type ReleaseStore,
    type RunReadStore,
    type RunStore,
    type StoredRunDetail
} from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import { CONNECTORS, type ConnectorRegistry, orgConnectionOf } from './connectors.ts'
import { logFields } from './error-text.ts'
import { matchesRevisionHash } from './revision-hash.ts'
import { type RunDispatchSnapshot, readRunDispatchSnapshot } from './run-dispatch-snapshot.ts'
import { calendarHold, mayRunAction, timeWindowOf } from './run-shared.ts'

export type DispatchPreflightReads = Pick<ConfigStore, 'getProject' | 'getRevision'> &
    Pick<ConnectionStore, 'getConnection'> &
    Pick<ProjectRoleStore, 'listApprovalCandidates'> &
    Pick<ReleaseStore, 'getRelease' | 'getReleaseSummary'> &
    Pick<RunStore, 'getRunAdmission' | 'getDispatchState'> &
    Pick<GuardedCallbackResultStore, 'getRunDetail' | 'databaseTime'> &
    Pick<RunReadStore, 'listDeploymentRuns'>

export interface DispatchPreflightOptions {
    store: DispatchPreflightReads
    /** What each kind of connection can run: the connectors this server offers. */
    registry?: ConnectorRegistry
    log?: { error(message: string): void }
}

/**
 * A queued run is sent within this long of when it last became due, or not at all: what was asked for and
 * approved then is not sent much later on its own, as when jobs that waited for a handler are first delivered.
 */
export const SEND_WITHIN_MS = 60 * 60_000
/** The furthest ahead a retry may be put off: that limit, with what dispatchRun adds to a provider's wait. */
export const LONGEST_PUT_OFF_MS = SEND_WITHIN_MS + RETRY_CLOCK_SKEW_MS

export type DispatchRefusalCode =
    | 'dispatch_expired'
    | 'dispatch_snapshot_unreadable'
    | 'dispatch_project_unavailable'
    | 'dispatch_config_invalid'
    | 'dispatch_action_removed'
    | 'dispatch_environment_removed'
    | 'dispatch_action_changed'
    | 'dispatch_environment_changed'
    | 'dispatch_release_missing'
    | 'dispatch_release_changed'
    | 'dispatch_release_unavailable'
    | 'dispatch_calendar_unreadable'
    | 'dispatch_frozen'
    | 'dispatch_outside_business_hours'
    | 'dispatch_action_hidden'
    | 'dispatch_rule_blocked'
    | 'dispatch_approvals_required'
    | 'dispatch_requester_not_allowed'
    | 'dispatch_connection_missing'
    | 'dispatch_connection_disabled'
    | 'dispatch_connection_unusable'
    | 'dispatch_connection_not_allowed'
    | 'dispatch_connection_protected_only'
    | 'dispatch_rerun_not_allowed'
    // Found by the job that sends it, after the preflight let it through or gave no verdict.
    | 'dispatch_template_failed'
    | 'dispatch_checklist_invalid'
    | 'dispatch_executor_unavailable'
    | 'dispatch_not_judged'
    | 'dispatch_gave_up'

/** Why a run may never be sent. */
export interface DispatchRefusal {
    runId: string
    /** The version judged: the run is ended only while nothing has written it since. */
    expectedVersion: number
    code: DispatchRefusalCode
    message: string
    words?: Words
    /** The time the message names, as it is written there. */
    instant?: string
}

export type DispatchPreflight =
    | {
          kind: 'send'
          run: StoredRunDetail
          /** The execution settings selected at admission: what the executor is given. */
          snapshot: RunDispatchSnapshot
          /** The live project, release and connection that were judged. */
          project: ProjectRow
          release: ReleaseRecord
          connection: ConnectionRow | null
          /** The release's runs that counted when it was judged, without this one: templates read these. */
          deploymentRuns: DeploymentRun[]
          /** The database's time it was judged at, and what the environment's calendar said then. */
          now: Date
          calendar: CalendarState
          /** Give these to dispatchRun unchanged. */
          claim: Required<Pick<DispatchInput, 'expectedVersion' | 'evidence'>> &
              Pick<DispatchInput, 'timeWindow'>
      }
    | ({ kind: 'refused' } & DispatchRefusal)
    /** Nothing to do: the run is not there, has left `queued`, or is the reconciler's. */
    | { kind: 'gone'; status: string }
    /** No verdict: a read failed, or what was read changed meanwhile. Leave the run alone and try again. */
    | { kind: 'retry'; reason: 'unavailable' | 'changed' }

/** When a run whose retry was put off may be sent again. One that is no time is dispatchRun's to refuse. */
export function putOffUntil({ executorState }: Pick<StoredRunDetail, 'executorState'>): number | undefined {
    const until = executorState?.retryNotBeforeMs
    return typeof until === 'number' && Number.isFinite(new Date(until).getTime()) ? until : undefined
}

/** What to say of a run that is not to be sent any more because of how long it has waited. */
function expiryOf(
    run: StoredRunDetail,
    dispatchAt: Date | null,
    now: Date
): { sentence: Told; instant: string } | undefined {
    const minutes = SEND_WITHIN_MS / 60_000
    const limit = `longer than the ${minutes} minutes Grant keeps a run`
    const until = putOffUntil(run)
    if (until !== undefined && until - now.getTime() > LONGEST_PUT_OFF_MS) {
        const instant = new Date(until).toISOString()
        const sentence = said('failure.put_off', {
            params: { untilAt: instant, minutes },
            message: `The provider asked Grant to wait until ${instant} before trying this run again, which is ${limit}, so it was not sent. Request the run again after that time.`
        })

        return { sentence, instant }
    }
    // Admission or the last approval made it due, and a retry put off since moves that. A run with no such
    // time stored is counted from when it was asked for, the earliest it can have been due.
    const due = Math.max((dispatchAt ?? run.createdAt).getTime(), until ?? 0)
    if (now.getTime() - due <= SEND_WITHIN_MS) return undefined
    const instant = new Date(due).toISOString()
    const sentence = said('failure.waited_too_long', {
        params: { sinceAt: instant, minutes },
        message: `This run has been waiting to be sent since ${instant}, ${limit}, so it was not sent. Request the run again if it is still wanted.`
    })

    return { sentence, instant }
}

/** Why a run is not sent: the sentence, with its id. */
interface Told {
    message: string
    words: Words
}

/** What is said of a run that was not sent because a value is over a size limit. */
const notSent = (tooLarge: TooLarge) => {
    const why = tooLargeSaid(tooLarge, 'So this run was not sent.')
    const params = { field: tooLarge.field }

    return tooLarge.advice
        ? said('failure.too_large_release', { params, message: `${why} Then start a new run.` })
        : said('failure.too_large_given', { params, message: why })
}

/** Whether the person who asked may still run the action: membership, `action.run` and the run list. */
async function requesterMayRun(
    store: DispatchPreflightReads,
    scope: OrgScope,
    projectId: string,
    action: Action,
    actorId: string,
    now: Date
) {
    // Only a person can start a run for now; any other actor is not judged, so it is not let through.
    if (!actorId.startsWith('user:')) return false
    const userId = actorId.slice('user:'.length)
    // Read at `now`, so that a role expired by then is not among them.
    const [member] = await store.listApprovalCandidates(scope, projectId, now, userId)
    if (member?.userId !== userId) return false
    return mayRunAction(action, member)
}

async function judge(
    store: DispatchPreflightReads,
    registry: ConnectorRegistry,
    scope: OrgScope,
    runId: string
): Promise<DispatchPreflight> {
    const run = await store.getRunDetail(runId)
    if (run?.orgId !== scope.orgId) return { kind: 'gone', status: 'missing' }
    if (run.status !== 'queued') return { kind: 'gone', status: run.status }
    if (run.dispatchUncertain) return { kind: 'gone', status: 'uncertain' }
    const refuse = (
        code: DispatchRefusalCode,
        { message, words }: Told,
        instant?: string
    ): DispatchPreflight => ({
        kind: 'refused',
        runId: run.id,
        expectedVersion: run.version,
        code,
        message,
        words,
        ...(instant && { instant })
    })
    const projectGone = () =>
        refuse(
            'dispatch_project_unavailable',
            said('failure.project_unavailable', {
                message:
                    'The project of this run is archived or no longer in this organization, so this run was not sent. If the project should be in use, restore it and start a new run.'
            })
        )

    const project = await store.getProject(run.projectId)
    if (project?.orgId !== scope.orgId) return projectGone()
    const snapshot = await readRunDispatchSnapshot(store, scope, run.id)
    if (!snapshot)
        return refuse(
            'dispatch_snapshot_unreadable',
            said('failure.snapshot_unreadable', {
                message:
                    'The settings this run was started with could not be read, so it was not sent. Start a new run. If that fails the same way, ask a Grant administrator to check the stored configuration revisions.'
            })
        )
    const { admission } = snapshot
    // Ahead of the checks against live state: a run this old is not sent, whatever has changed since.
    const expired = expiryOf(run, admission.dispatchAt, await store.databaseTime())
    if (expired) return refuse('dispatch_expired', expired.sentence, expired.instant)
    const state = await store.getDispatchState(scope, {
        runId: run.id,
        projectId: project.id,
        releaseId: admission.releaseId,
        releaseRevision: admission.releaseRevision,
        actionId: admission.actionId,
        environmentId: admission.environmentId,
        rerun: snapshot.action.rerun
    })
    // The run or its project was written since it was read: the next look says how it stands.
    if (!state) return { kind: 'retry', reason: 'changed' }
    if (state.archived) return projectGone()

    const policyId = project.publishedRevisionId
    /** Each says whether something read here that a refusal may rest on is still current. */
    const stillCurrent = [async () => (await store.getProject(project.id))?.publishedRevisionId === policyId]
    // A refusal is final, so it must not rest on what has been replaced meanwhile.
    const refuseUnlessMoved = async (
        code: DispatchRefusalCode,
        sentence: Told,
        instant?: string
    ): Promise<DispatchPreflight> => {
        for (const current of stillCurrent)
            if (!(await current())) return { kind: 'retry', reason: 'changed' }
        return refuse(code, sentence, instant)
    }
    const published = policyId
        ? await store.getRevision(policyId, { orgId: scope.orgId, projectId: project.id, exactId: true })
        : undefined
    const policy =
        published?.status === 'published' && matchesRevisionHash(published)
            ? parseConfig(published.document).config
            : undefined
    // A publish since the project was read moved the pointer; one that stayed put names a broken revision.
    if (!policyId || !published || !policy)
        return refuseUnlessMoved(
            'dispatch_config_invalid',
            said('failure.config_unverified', {
                message:
                    'The published configuration could not be verified, so this run was not sent. Ask a project builder to publish the configuration again, then start a new run.'
            })
        )

    const action = policy.actions.find(({ id }) => id === admission.actionId)
    if (!action)
        return refuseUnlessMoved(
            'dispatch_action_removed',
            said('failure.action_removed', {
                params: { action: admission.actionId },
                message: `The action \`${admission.actionId}\` is no longer in the published configuration, so this run was not sent. Start a new run with an action the project still has.`
            })
        )
    const environment = policy.environments.find(({ id }) => id === admission.environmentId) ?? null
    if (admission.environmentId !== null && !environment)
        return refuseUnlessMoved(
            'dispatch_environment_removed',
            said('failure.environment_removed', {
                params: { environment: String(admission.environmentId) },
                message: `The environment \`${admission.environmentId}\` is no longer in the published configuration, so this run was not sent. Start a new run for an environment the project still has.`
            })
        )
    // What a publish expires a waiting approval for.
    const changed =
        policyId === admission.configRevisionId
            ? undefined
            : changedRunTargets(snapshot.document, published.document)
    if (changed?.all || changed?.actions.includes(action.id))
        return refuseUnlessMoved(
            'dispatch_action_changed',
            said('failure.action_changed', {
                params: { action: action.id },
                message: `The settings of the action \`${action.id}\` were changed and published after this run was started, so it was not sent. Review the action, then start a new run.`
            })
        )
    if (environment && changed?.environments.includes(environment.id))
        return refuseUnlessMoved(
            'dispatch_environment_changed',
            said('failure.environment_changed', {
                params: { environment: environment.id },
                message: `The protection or approval settings of the environment \`${environment.id}\` were changed and published after this run was started, so it was not sent. Start a new run.`
            })
        )

    const release = await store.getRelease(scope, admission.releaseId)
    stillCurrent.push(
        async () =>
            (await store.getReleaseSummary(scope, admission.releaseId))?.rowVersion === release?.rowVersion
    )
    if (release?.projectId !== project.id)
        return refuseUnlessMoved(
            'dispatch_release_missing',
            said('failure.release_gone', {
                message:
                    'The release of this run is no longer in the project, so it was not sent. Start a new run for a current release.'
            })
        )
    if (release.revision !== admission.releaseRevision)
        return refuseUnlessMoved(
            'dispatch_release_changed',
            said('failure.release_rebuilt', {
                params: { before: admission.releaseRevision, now: release.revision },
                message: `The release was built or announced again after this run was started (revision ${admission.releaseRevision}, now ${release.revision}), so it was not sent. Check the release, then start a new run.`
            })
        )
    if (!matchesActionTarget(action, release.releaseTypeId, release.status, environment?.id ?? null))
        return refuseUnlessMoved(
            'dispatch_release_unavailable',
            said('failure.release_state', {
                params: { status: release.status, action: action.id },
                message: `The release is now ${release.status}, and the action \`${action.id}\` is not available for it, so this run was not sent. Start a new run for a release the action allows.`
            })
        )

    const now = await store.databaseTime()
    const calendar = calendarAt(environment, now, policy.project.timezone)
    if (calendar.kind === 'unavailable')
        return refuseUnlessMoved(
            'dispatch_calendar_unreadable',
            said('failure.calendar_unreadable', {
                params: { environment: String(environment?.id) },
                message: `The calendar of the environment \`${environment?.id}\` could not be read, so this run was not sent. Ask a project builder to check its freeze windows and business hours, then start a new run.`
            })
        )
    const hold = calendarHold(calendar.state)
    if (hold)
        return hold.ends
            ? refuseUnlessMoved(
                  'dispatch_frozen',
                  said('failure.frozen', {
                      params: {
                          environment: String(environment?.id),
                          untilAt: hold.ends.toISOString(),
                          why: String(hold.freezeReason)
                      },
                      message: `The environment \`${environment?.id}\` is frozen until ${hold.ends.toISOString()} (${hold.freezeReason}), so this run was not sent. Start a new run after the freeze ends.`
                  }),
                  hold.ends.toISOString()
              )
            : refuseUnlessMoved(
                  'dispatch_outside_business_hours',
                  said('failure.outside_hours', {
                      params: { environment: String(environment?.id) },
                      message: `It is outside the business hours of the environment \`${environment?.id}\`, so this run was not sent. Start a new run during its business hours.`
                  })
              )

    // The run that is judged does not see itself.
    const deploymentRuns = await store.listDeploymentRuns(scope, project.id, [release.id], runId)
    const context = runRuleContext({
        release,
        config: policy,
        project,
        environment,
        calendar: calendar.state,
        now,
        deploymentRuns
    })
    // What the action's condition and the rules may take together.
    const work = newWorkBudget()
    const available = actionAvailability(action, context, { work })
    if (!available.visible)
        return refuseUnlessMoved(
            'dispatch_action_hidden',
            available.tooLarge
                ? notSent(available.tooLarge)
                : available.detail
                  ? said('failure.condition_too_much', {
                        message: `${available.detail} So this run was not sent. Ask a project builder to simplify them and publish, then start a new run.`
                    })
                  : available.expressionError
                    ? said('failure.condition_broken', {
                          params: { action: action.id, code: available.expressionError },
                          message: `The visibility condition of the action \`${action.id}\` could not be evaluated (${available.expressionError}), so this run was not sent. Ask a project builder to fix the condition and publish, then start a new run.`
                      })
                    : said('failure.condition_false', {
                          params: { action: action.id },
                          message: `The action \`${action.id}\` is no longer offered for this release, because its visibility condition is now false, so this run was not sent. Check the release, then start a new run if the action is offered again.`
                      })
        )
    const effects = ruleEffectsFor(evaluateActionRules(policy.rules, context, { work }), action.id)
    if (blockedByRules(effects)) {
        const blocking = effects.reasons.filter(({ outcomes }) =>
            [...outcomes.hide, ...outcomes.disable].includes(action.id)
        )
        // A rule that cannot be evaluated blocks too (D-07.4), but nothing says that it matched.
        const matched = blocking.filter(({ expressionError }) => !expressionError)
        const named = matched.map(({ ruleId }) => `\`${ruleId}\``).join(', ')
        // Those that are broken in themselves: one that there was only no room for is not to be fixed.
        const failed = blocking
            .filter(({ expressionError, together }) => expressionError && !together)
            .map(({ ruleId, expressionError }) => `rule \`${ruleId}\`, ${expressionError}`)
            .join('; ')
        const tooLarge = blocking.find((applied) => applied.tooLarge)?.tooLarge
        return refuseUnlessMoved(
            'dispatch_rule_blocked',
            tooLarge
                ? notSent(tooLarge)
                : matched.length
                  ? said('failure.rule_matched', {
                        params: { action: action.id, rules: matched.map(({ ruleId }) => ruleId) },
                        message: `A project rule now blocks the action \`${action.id}\` (rule ${named}), so this run was not sent. Start a new run once the rule no longer matches, or ask a project builder to review it.`
                    })
                  : failed
                    ? said('failure.rule_broken', {
                          params: { action: action.id, failed },
                          message: `A project rule for the action \`${action.id}\` could not be evaluated (${failed}), so this run was not sent. Ask a project builder to fix the rule and publish, then start a new run.`
                      })
                    : said('failure.rules_too_much', {
                          params: { action: action.id },
                          message: `${TOO_MUCH_TOGETHER} So a rule for the action \`${action.id}\` could not be evaluated and this run was not sent. Ask a project builder to simplify them and publish, then start a new run.`
                      })
        )
    }
    const { required } = runApprovalRequirement(action, environment, asksApproval(effects, calendar.state))
    if (required > admission.approvalsRequired) {
        // A rule that there was no room for asks too (D-07.4). Where only such a one does, that is what is said.
        const requiresApproval = effects.reasons.some(
            ({ together, outcomes }) => !together && outcomes.requireApproval.includes(action.id)
        )
        const known = runApprovalRequirement(
            action,
            environment,
            asksApproval({ ...effects, requiresApproval }, calendar.state)
        )
        return refuseUnlessMoved(
            'dispatch_approvals_required',
            known.required > admission.approvalsRequired
                ? said('failure.approvals_raised', {
                      params: { required, admitted: admission.approvalsRequired },
                      message: `This run now needs ${required} ${required === 1 ? 'approval' : 'approvals'} and was admitted with ${admission.approvalsRequired}, so it was not sent. Start a new run so that it can be approved.`
                  })
                : said('failure.approval_rules_too_much', {
                      params: { action: action.id },
                      message: `${TOO_MUCH_TOGETHER} So a rule that may ask for approval of the action \`${action.id}\` could not be evaluated and this run was not sent. Ask a project builder to simplify them and publish, then start a new run.`
                  })
        )
    }
    if (!(await requesterMayRun(store, scope, project.id, action, run.actorId, now)))
        return refuseUnlessMoved(
            'dispatch_requester_not_allowed',
            said('failure.requester_not_allowed', {
                params: { action: action.id },
                message: `The person who asked for this run may no longer run the action \`${action.id}\`, so it was not sent. Ask someone who may to start a new run.`
            })
        )

    const { kind, connection: connectionId } = action.executor
    let connection: ConnectionRow | null = null
    if (connectionId || EXECUTOR_CAPABILITIES[kind].connection) {
        connection = (connectionId && (await store.getConnection(scope, connectionId))) || null
        if (connectionId)
            stillCurrent.push(
                async () =>
                    (await store.getConnection(scope, connectionId))?.rowVersion === connection?.rowVersion
            )
        if (!connection)
            return refuseUnlessMoved(
                'dispatch_connection_missing',
                said('failure.connection_missing', {
                    params: { action: action.id },
                    message: `The connection of the action \`${action.id}\` no longer exists, so this run was not sent. Choose a connection for the action, publish, then start a new run.`
                })
            )
        if (connection.status === 'disabled')
            return refuseUnlessMoved(
                'dispatch_connection_disabled',
                said('failure.connection_off', {
                    params: { name: connection.name },
                    message: `The connection \`${connection.name}\` is turned off, so this run was not sent. Turn it on, then start a new run.`
                })
            )
        // Its limits as they are now, against the environment as published now.
        const limited = connectionRefusal(connection, project.id, environment)
        if (limited === 'project_not_allowed')
            return refuseUnlessMoved(
                'dispatch_connection_not_allowed',
                said('failure.connection_not_allowed', {
                    params: { name: connection.name },
                    message: `This project may not use the connection \`${connection.name}\`, so this run was not sent. Ask an owner or admin of the organization to allow the project, then start a new run.`
                })
            )
        if (limited === 'environment_not_protected')
            return refuseUnlessMoved(
                'dispatch_connection_protected_only',
                said('failure.connection_protected_only', {
                    params: { name: connection.name },
                    message: `The connection \`${connection.name}\` sends only to protected environments, and this run is not for one in the published configuration, so it was not sent. Run it in a protected environment, or ask an owner or admin of the organization to change the connection.`
                })
            )
        if (!orgConnectionOf(connection.kind, registry).executorKinds?.includes(kind))
            return refuseUnlessMoved(
                'dispatch_connection_unusable',
                said('failure.connection_unusable', {
                    params: { name: connection.name, kind },
                    message: `The connection \`${connection.name}\` can no longer run \`${kind}\`, so this run was not sent. Choose another connection for the action, publish, then start a new run.`
                })
            )
    }
    if (!state.rerunAllowed)
        return refuseUnlessMoved(
            'dispatch_rerun_not_allowed',
            said('failure.rerun_not_allowed', {
                params: { action: action.id },
                message: `The rerun policy of the action \`${action.id}\` no longer allows this run: another run of this release revision and environment has succeeded or is still active. Check that run.`
            })
        )

    return {
        kind: 'send',
        run,
        snapshot,
        project,
        release,
        connection,
        deploymentRuns,
        now,
        calendar: calendar.state,
        claim: {
            expectedVersion: run.version,
            // With or without a calendar policy: a rule or `visibleWhen` may read the time.
            timeWindow: timeWindowOf(calendar.state),
            evidence: {
                orgId: scope.orgId,
                projectId: project.id,
                releaseId: release.id,
                releaseRevision: release.revision,
                releaseRowVersion: release.rowVersion,
                actionId: action.id,
                environmentId: admission.environmentId,
                publishedRevisionId: policyId,
                rerun: action.rerun,
                connection: connection && { id: connection.id, rowVersion: connection.rowVersion },
                ...(readsDeployments(policy, action) && {
                    deploymentRuns: deploymentRuns.map(({ number, status }) => ({ number, status }))
                })
            }
        }
    }
}

/**
 * Read live state and say whether the run may be sent now. Writes nothing. A read that fails is no verdict
 * on the run.
 */
export async function preflightRunDispatch(
    { store, registry = CONNECTORS, log }: DispatchPreflightOptions,
    scope: OrgScope,
    runId: string
): Promise<DispatchPreflight> {
    try {
        return await judge(store, registry, scope, runId)
    } catch (error) {
        log?.error(`dispatch preflight of run ${runId} failed: ${JSON.stringify(logFields(error))}`)
        return { kind: 'retry', reason: 'unavailable' }
    }
}
