// SPDX-License-Identifier: Apache-2.0
// What a run start would find of an action, told as checks (US-024, 09 §13.3). Nothing is written or sent.

import { isRunApproverEligible } from '@grantgate/auth'
import {
    actionAvailability,
    asksApproval,
    type CalendarState,
    evaluateActionRules,
    matchesActionTarget,
    ruleEffectsFor,
    runApprovalPolicy,
    runLocks,
    runRuleContext,
    validateRunInputs
} from '@grantgate/core'
import { type ProjectRoleStore, type RunStore, usableAccountId } from '@grantgate/db'
import type { z } from 'zod'
import type * as api from './dry-run.docs.ts'
import type { PreviewPorts, RequestFacts } from './dry-run-request.ts'
import type { DispatchFacts } from './run-dispatch-request.ts'
import { calendarHold, liveRoles, mayRunAction, needsStepUp } from './run-shared.ts'

const MIN_REASON = 10

type Asked = z.infer<typeof api.dryRunBody>
export type Check = z.infer<typeof api.dryRun>['checks'][number]
export type Say = (check: Check['check'], outcome: Check['outcome'], message: string) => void

export interface CheckPorts extends PreviewPorts {
    store: PreviewPorts['store'] &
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

/** What a start would find of each thing it judges, in the order it judges them. */
export async function judge(
    tried: Tried,
    calendar: CalendarState,
    ports: CheckPorts,
    say: Say
): Promise<{ inputs?: DispatchFacts['snapshot']['admission']['inputs']; approvals: number }> {
    const { project, config, action, environment, release, sample, person, asked, now } = tried
    const context = runRuleContext({ release, config, project, environment, calendar, now })
    const where = environment ? `in ${environment.name}` : 'without an environment'
    const available = actionAvailability(action, context)

    if (!matchesActionTarget(action, release.releaseTypeId, release.status, environment?.id ?? null)) {
        say(
            'availability',
            'blocks',
            `This action is not offered for a ${release.releaseTypeId} release that is ${release.status}, ${where}.`
        )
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

    const effects = ruleEffectsFor(evaluateActionRules(config.rules, context), action.id)

    for (const { ruleId, reason, outcomes, expressionError } of effects.reasons) {
        const said = `${ruleId}: ${reason}${expressionError ? ` (${expressionError})` : ''}`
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

    const protectedEnvironment = environment?.protected === true
    const typed =
        effects.visibility === 'warned' ||
        action.guards.confirm === 'typed' ||
        (protectedEnvironment && action.style === 'danger')

    if (typed) {
        say('confirmation', 'asks', `Type ${(environment?.name ?? release.tag).trim()} to confirm.`)
    } else if (protectedEnvironment || action.guards.confirm === 'dialog') {
        say('confirmation', 'asks', 'Confirm the action.')
    } else {
        say('confirmation', 'passes', 'No confirmation is asked.')
    }

    if (!typed && !action.guards.reasonRequired) {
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

    const inputs = validateRunInputs(action.inputs, asked.inputs, {
        ...context,
        action: {
            id: action.id,
            label: action.label,
            style: action.style,
            executorKind: action.executor.kind
        },
        actor: { ...person, groups: [], source: 'web' }
    })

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

    return { ...(inputs.ok && { inputs: inputs.inputs }), approvals: needed }
}
