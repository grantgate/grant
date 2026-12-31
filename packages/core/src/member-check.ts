// SPDX-License-Identifier: Apache-2.0
// Whether the members there are can run and approve a configuration's actions (03 §8.6: CFG-700, CFG-713).
// Both are warnings: members and their roles change without the configuration.

import {
    type Action,
    actionPlaces,
    approverList,
    type ConfigIssue,
    configIssue,
    type Environment,
    type ProjectConfig,
    runApprovalRequirement,
    type Segment
} from '@grantgate/config-model'
import { said } from '@grantgate/words'
import type { ConfigMembers } from './ports.ts'
import { namesTeamsOnly } from './unavailable.ts'

/** An action that the members there are cannot run, or cannot approve as often as it asks, in one place. */
export type MemberShortfall = { index: number; action: Action } & (
    | { kind: 'nobody_runs' }
    | { kind: 'too_few_approvers'; environment: Environment | null; required: number; eligible: number }
)

/** Where the members fall short of what the actions ask, by the rules a run is admitted and approved by. */
export function* memberShortfalls(
    config: Pick<ProjectConfig, 'actions' | 'environments'>,
    members: ConfigMembers
): Generator<MemberShortfall> {
    for (const [index, action] of config.actions.entries()) {
        if (!members.canRun(action)) yield { kind: 'nobody_runs', index, action }

        for (const environment of actionPlaces(config, action)) {
            // What a rule asks for on top depends on the release it is run for.
            const { required } = runApprovalRequirement(action, environment, false)
            if (!required) continue
            const eligible = members.approvers(action, environment)
            if (eligible >= required) continue
            yield { kind: 'too_few_approvers', index, action, environment, required, eligible }
        }
    }
}

export function* memberIssues(config: ProjectConfig, members: ConfigMembers): Generator<ConfigIssue> {
    for (const short of memberShortfalls(config, members)) {
        const { action } = short
        const at = (guard: string): Segment[] => ['actions', short.index, 'guards', guard]

        // A list that names only teams is refused at the list (CFG-506), so it is not told of here as well.
        if (short.kind === 'nobody_runs') {
            if (namesTeamsOnly(action.guards.run)) continue
            const { roles, users, groups } = action.guards.run
            // A list names who of those able to run may: naming alone lets nobody run.
            const listed = roles.length || users.length || groups.length
            const then = listed
                ? ', and then see that who may run it names them, by a role or a verified email'
                : ''
            const why = said('CFG-700', {
                params: { action: action.id, listed: listed ? 'yes' : 'no' },
                message: `Nobody can run \`${action.id}\` with the current members. Give a member the deployer or project admin role in this project, or the organization owner or admin role${then}.`
            })

            yield configIssue(config, 'CFG-700', at('run'), why, { action: action.id })
        } else {
            const { environment, required, eligible } = short
            const list = approverList(action, environment)
            if (list && namesTeamsOnly(list)) continue
            const where = environment ? ` in \`${environment.id}\`` : ''
            const others = members.preventsSelfApproval(action, environment)
            const why = said('CFG-713', {
                params: {
                    action: action.id,
                    n: required,
                    m: eligible,
                    env: environment?.id ?? '',
                    where: environment ? 'here' : 'anywhere',
                    without: others ? 'yes' : 'no'
                },
                message: `\`${action.id}\` needs ${required} ${required === 1 ? 'approval' : 'approvals'}${where} but only ${eligible} ${eligible === 1 ? 'member' : 'members'} can approve${others ? ', not counting who asks for the run' : ''}. Allow more members to approve it, or lower what is required.`
            })

            yield configIssue(config, 'CFG-713', at('approvals'), why, {
                action: action.id,
                n: required,
                m: eligible,
                ...(environment && { environment: environment.id })
            })
        }
    }
}
