// SPDX-License-Identifier: Apache-2.0
// What a run start, publishing the draft and sending the run would each find of an action, told as checks
// (US-024, 09 §13.3). Nothing is written or sent.

import { isRunApproverEligible } from '@grantgate/auth'
import {
    type Action,
    type ConfigIssue,
    confirmationAsked,
    type Environment,
    EXECUTOR_CAPABILITIES,
    needsStepUp,
    type ProjectConfig
} from '@grantgate/config-model'
import {
    actionAvailability,
    asksApproval,
    type CalendarState,
    checkConfig,
    evaluateActionRules,
    matchesActionTarget,
    newWorkBudget,
    ruleEffectsFor,
    runApprovalPolicy,
    runLocks,
    runRuleContext,
    tooLargeSaid,
    validateRunInputs
} from '@grantgate/core'
import {
    type ConfigStore,
    type ConnectionStore,
    type ProjectRoleStore,
    type RevisionRow,
    type RunStore,
    usableAccountId
} from '@grantgate/db'
import type { z } from 'zod'
import { configMembers } from './config-members.ts'
import { orgConnections } from './connectors.ts'
import type * as api from './dry-run.docs.ts'
import { connectionOf, type Previewed, type PreviewPorts, type RequestFacts } from './dry-run-request.ts'
import { CHECK_CONTEXT } from './project-config.ts'
import { matchesRevisionHash } from './revision-hash.ts'
import { type DispatchFacts, sourcesTaken } from './run-dispatch-request.ts'
import { calendarHold, liveRoles, mayRunAction } from './run-shared.ts'

const MIN_REASON = 10
/** As many publish errors as one check names. */
const MAX_NAMED = 10

type Asked = z.infer<typeof api.dryRunBody>
export type Check = z.infer<typeof api.dryRun>['checks'][number]
export type Say = (check: Check['check'], outcome: Check['outcome'], message: string) => void

export interface CheckPorts extends PreviewPorts {
    store: PreviewPorts['store'] &
        Pick<ConnectionStore, 'listConnectionKinds'> &
        Pick<ProjectRoleStore, 'listApprovalCandidates'> &
        Pick<RunStore, 'findRunHolds'>
}

/** What is asked of the request, ready to be judged. */
export interface Tried extends Omit<RequestFacts, 'calendar' | 'inputs' | 'reason' | 'approvals'> {
    sample: boolean
    orgRole: string
    projectRoles: Parameters<typeof mayRunAction>[1]['projectRoles']
    asked: Asked
}

/**
 * The publish errors that are about the action, or about what bears on it here: the environment, the
 * release's type, the rules that name it, and the sources a workflow takes its repository or branch from.
 */
function concerning(
    issues: readonly ConfigIssue[],
    config: ProjectConfig,
    action: Action,
    environment: Environment | null,
    releaseTypeId: string
) {
    const its = {
        actions: config.actions.indexOf(action),
        environments: environment ? config.environments.indexOf(environment) : -1,
        releaseTypes: config.releaseTypes.findIndex((type) => type.id === releaseTypeId)
    }
    const taken =
        action.executor.kind === 'github.workflow_dispatch'
            ? Object.values(sourcesTaken(action.executor.config, config.sources))
            : []
    const sources = taken.flatMap((source) => (source ? [config.sources.indexOf(source)] : []))
    const names = (at: number) => {
        const then = config.rules[at]?.then

        return (
            then !== undefined &&
            [...then.hide, ...then.disable, ...then.warn, ...then.requireApproval, then.recommend].includes(
                action.id
            )
        )
    }

    return issues.filter(
        ({ pointer: [section, at] }) =>
            (section === 'actions' && at === its.actions) ||
            (section === 'environments' && at === its.environments) ||
            (section === 'releaseTypes' && at === its.releaseTypes) ||
            (section === 'sources' && sources.includes(at as number)) ||
            (section === 'rules' && names(at as number))
    )
}

/** Why publishing the draft would be refused. */
export async function draftErrors(
    revision: RevisionRow,
    project: Tried['project'],
    now: Date,
    ports: {
        store: Parameters<typeof orgConnections>[0] &
            Pick<ProjectRoleStore, 'listApprovalCandidates'> &
            Pick<ConfigStore, 'getPublished'>
    }
) {
    const scope = { orgId: project.orgId }
    const published = project.publishedRevisionId ? await ports.store.getPublished(project.id) : undefined
    const { errors } = checkConfig(revision.document, {
        ...CHECK_CONTEXT,
        connections: await orgConnections(ports.store)(project.orgId),
        project: { id: project.id, published: published?.document },
        members: configMembers(await ports.store.listApprovalCandidates(scope, project.id, now))
    })

    return errors
}

/** What a start would refuse, or publishing the draft would, before anything is judged of the run. */
export function judgeConfiguration(
    which: 'draft' | 'published',
    revision: RevisionRow,
    tried: Tried,
    errors: Awaited<ReturnType<typeof draftErrors>>,
    say: Say
) {
    const { project, config, action, environment, release } = tried

    if (which === 'published') {
        if (matchesRevisionHash(revision)) {
            say('configuration', 'passes', 'The published configuration is as it was published.')
        } else {
            say(
                'configuration',
                'blocks',
                'The published configuration could not be verified, so a start would be refused. Ask a Grant administrator to check the stored revision.'
            )
        }

        return
    }

    const its = concerning(errors, config, action, environment, release.releaseTypeId)
    // As publishing asks it, before it looks at the document.
    const behind = revision.baseRevisionId !== project.publishedRevisionId

    if (behind) {
        say(
            'configuration',
            'blocks',
            'Another revision was published after this draft was written, so publishing it would be refused. Read the published configuration again, reapply the change and write it as a new draft.'
        )
    }

    if (its.length > 0) {
        const named = its
            .slice(0, MAX_NAMED)
            .map(({ code, path, message }) => `${path}: ${message} (${code}).`)
        const more = its.length > named.length ? ` And ${its.length - named.length} more.` : ''

        say('configuration', 'blocks', `Publishing this draft would be refused. ${named.join(' ')}${more}`)
    } else if (behind) {
        // Said above: nothing here passes.
    } else if (errors.length > 0) {
        say(
            'configuration',
            'passes',
            'No publish error is about this action, but other errors keep this draft from being published.'
        )
    } else {
        say('configuration', 'passes', 'The draft has no error that would keep it from being published.')
    }
}

/** What a start would find of each thing it judges, in the order it judges them. */
export async function judge(
    tried: Tried,
    calendar: CalendarState,
    ports: CheckPorts,
    say: Say
): Promise<{ inputs?: DispatchFacts['snapshot']['admission']['inputs']; untold?: true; approvals: number }> {
    const { project, config, action, environment, release, sample, person, asked, now } = tried
    const { deploymentRuns } = tried
    const context = runRuleContext({
        release,
        config,
        project,
        environment,
        calendar,
        now,
        deploymentRuns
    })
    const where = environment ? `in ${environment.name}` : 'without an environment'
    // The same budget as a start has, taken in the same order.
    const work = newWorkBudget()
    const available = actionAvailability(action, context, { work })

    if (!matchesActionTarget(action, release.releaseTypeId, release.status, environment?.id ?? null)) {
        say(
            'availability',
            'blocks',
            `This action is not offered for a ${release.releaseTypeId} release that is ${release.status}, ${where}.`
        )
    } else if (!available.visible && available.tooLarge) {
        say('availability', 'blocks', tooLargeSaid(available.tooLarge, 'So a start would be refused.'))
    } else if (!available.visible && available.detail) {
        say('availability', 'blocks', `${available.detail} So a start would be refused. Simplify them.`)
    } else if (!available.visible && available.expressionError) {
        say(
            'availability',
            'blocks',
            `The action’s visibility condition could not be evaluated (${available.expressionError}), so a start would be refused. Correct the condition.`
        )
    } else if (!available.visible) {
        say('availability', 'blocks', `The action’s visibleWhen does not hold for this release ${where}.`)
    } else {
        say('availability', 'passes', 'The action is offered for this release here.')
    }

    const effects = ruleEffectsFor(evaluateActionRules(config.rules, context, { work }), action.id)

    for (const { ruleId, reason, outcomes, expressionError, tooLarge } of effects.reasons) {
        const advice = tooLarge?.advice ? ` ${tooLarge.advice}` : ''
        const said = `${ruleId}: ${reason}${advice}${expressionError ? ` (${expressionError})` : ''}`
        const does = (outcome: 'hide' | 'disable' | 'warn' | 'requireApproval') =>
            outcomes[outcome].includes(action.id)

        // One rule can do several of these, and each is told.
        if (does('hide') || does('disable')) say('rules', 'blocks', said)
        if (does('warn')) say('rules', 'warns', said)
        if (does('requireApproval')) say('rules', 'asks', said)
        if (outcomes.recommend !== action.id) continue

        if (effects.recommended) say('rules', 'recommends', said)
        else {
            say(
                'rules',
                'passes',
                `${said} (An earlier rule recommends another action, so this one is not shown as recommended.)`
            )
        }
    }

    if (effects.reasons.length === 0) say('rules', 'passes', 'No project rule applies to this action.')

    const hold = calendarHold(calendar)

    if (hold) {
        const why = hold.freezeReason ? `: ${hold.freezeReason}` : ''
        const until = hold.ends ? ` (until ${hold.ends.toISOString()})` : ''

        say('calendar', 'blocks', `${hold.title}${why}${until}.`)
    } else {
        say('calendar', 'passes', 'No freeze or business hours hold it now.')
    }

    if (!usableAccountId(person.id)) {
        say(
            'run_list',
            'blocks',
            'A start by you would be refused: the id of your account is not stored the way Grant writes ids. Ask a Grant administrator to correct your account.'
        )
    } else if (
        mayRunAction(action, {
            orgRole: tried.orgRole,
            projectRoles: tried.projectRoles,
            verifiedEmail: person.email
        })
    ) {
        say('run_list', 'passes', 'You may run this action.')
    } else {
        say(
            'run_list',
            'blocks',
            'A start by you would be refused: no role of yours can run actions here, or the action’s run list does not name you.'
        )
    }

    const { confirm, reasonRequired } = confirmationAsked(action, environment, effects, release.tag)

    if (confirm?.kind === 'typed') {
        say('confirmation', 'asks', `Type ${confirm.expected} to confirm.`)
    } else if (confirm) {
        say('confirmation', 'asks', 'Confirm the action.')
    } else {
        say('confirmation', 'passes', 'No confirmation is asked.')
    }

    if (!reasonRequired) {
        say('reason', 'passes', 'No reason is asked.')
    } else if ([...(asked.reason ?? '')].length < MIN_REASON) {
        say('reason', 'asks', `A reason of at least ${MIN_REASON} characters is asked for.`)
    } else {
        say('reason', 'passes', 'The reason is enough.')
    }

    if (needsStepUp(action, environment)) {
        say('step_up', 'asks', 'A passkey confirmation is asked for when the run is started.')
    } else {
        say('step_up', 'passes', 'No passkey confirmation is asked.')
    }

    const given = {
        ...context,
        action: {
            id: action.id,
            label: action.label,
            style: action.style,
            executorKind: action.executor.kind
        },
        actor: { ...person, groups: [], source: 'web' as const }
    }
    const inputs = validateRunInputs(action.inputs, asked.inputs, given, work)

    if (inputs.ok) {
        say('inputs', 'passes', 'The inputs are accepted.')
    } else {
        const each = inputs.issues.map(
            ({ pointer, message }) => `${pointer.slice('/inputs/'.length)}: ${message}`
        )

        say('inputs', 'blocks', each.join(' '))
    }

    const scope = { orgId: project.orgId }
    const needed = runApprovalPolicy(action, environment, asksApproval(effects, calendar), now).required

    if (needed === 0) {
        say('approvals', 'passes', 'No approval is asked.')
    } else {
        const members = await ports.store.listApprovalCandidates(scope, project.id, now)
        // How many, and never who: names and addresses are not this answer's to give.
        const eligible = members.filter(
            (member) =>
                usableAccountId(member.userId) &&
                isRunApproverEligible(action, environment, `user:${person.id}`, {
                    ...member,
                    projectRoles: liveRoles(member, now)
                })
        ).length
        const asks = `${needed === 1 ? 'One approval is' : `${needed} approvals are`} needed; ${eligible} ${eligible === 1 ? 'person' : 'people'} could give ${needed === 1 ? 'it' : 'them'} now.`

        say('approvals', eligible < needed ? 'blocks' : 'asks', asks)
    }

    const target = {
        projectId: project.id,
        releaseId: release.id,
        actionId: action.id,
        environmentId: environment?.id ?? null
    }
    // A lock by environment has nothing to name without one.
    const byEnvironment = action.lock.scope === 'environment' || action.lock.scope === 'release_environment'
    const unnamed = byEnvironment && !environment
    const locks = unnamed ? undefined : runLocks(action.lock, target)
    const holds = await ports.store.findRunHolds({
        ...scope,
        ...target,
        ...(locks ?? { lockKey: null, envKey: null, envExclusive: false }),
        releaseRevision: release.revision,
        // A sample was never run.
        rerun: sample ? 'always' : action.rerun,
        now
    })

    if (holds.lock) {
        say(
            'lock',
            'blocks',
            `Run #${holds.lock.number} (${holds.lock.status}) holds the lock, so a start would be refused until it ends.`
        )
    } else if (unnamed) {
        say('lock', 'not_judged', 'The lock is by environment, and none was asked for.')
    } else {
        say('lock', 'passes', locks?.lockKey ? 'Nothing holds the lock now.' : 'This action takes no lock.')
    }

    if (sample) {
        say('rerun', 'not_judged', 'A sample was never run, so the rerun rule has nothing to judge.')
        say('supersede', 'not_judged', 'A sample supersedes nothing and nothing supersedes it.')
    } else if (holds.rerun) {
        const how = holds.rerun.status === 'succeeded' ? 'has succeeded' : 'is still under way'

        say(
            'rerun',
            'blocks',
            `Run #${holds.rerun.number} of this release here ${how}, so the rerun rule refuses another.`
        )
    } else {
        say('rerun', 'passes', 'The rerun rule allows a run.')
    }

    return { ...(inputs.ok ? { inputs: inputs.inputs } : { untold: inputs.untold }), approvals: needed }
}

/** Whether what was built could be sent: judged of the connection, and of the request itself. */
export async function judgeSend(tried: Tried, sent: Previewed, built: boolean, ports: CheckPorts, say: Say) {
    const { action } = tried
    const { kind, connection } = action.executor
    // Where no request was asked for, nothing has read the connection yet.
    const blocked = built ? sent.blocked : (await connectionOf(tried, ports)).problems

    for (const why of blocked) say('connection', 'blocks', why)

    if (blocked.length === 0) {
        if (!connection && !EXECUTOR_CAPABILITIES[kind].connection) {
            say('connection', 'passes', 'This action needs no connection.')
        } else if (sent.request === null) {
            say(
                'connection',
                'not_judged',
                'The connection is on and has what its kind always needs. Which secrets the request names, and where it goes, cannot be judged without a request.'
            )
        } else {
            say('connection', 'passes', 'Nothing here keeps a run from being sent.')
        }
    }

    const { requestError } = sent

    if (requestError === undefined) say('request', 'passes', 'The request could be built.')
    else if (!built) say('request', 'not_judged', requestError)
    else if (blocked.includes(requestError)) {
        say('request', 'not_judged', 'There is no request without the connection.')
    } else say('request', 'blocks', requestError)
}
