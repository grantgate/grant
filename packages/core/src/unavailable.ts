// SPDX-License-Identifier: Apache-2.0
// What a configuration may hold that this version cannot run (CFG-506, .plan/03 §8.3, §15): a button that has
// one could be published, and a press of it would be refused. Where every press would be, it is an error;
// where some would run, a warning. The schema takes all of it, as it is planned, and what is published
// already is read as before: only a check says so.

import {
    type Action,
    actionPlaces,
    approverList,
    type ConfigIssue,
    configIssue,
    type ExecutorKind,
    INPUT_TYPES,
    type ProjectConfig,
    runApprovalRequirement,
    type Segment
} from '@grantgate/config-model'
import { said, type Words } from '@grantgate/words'
import { inputTypeSupported, takesOptions } from './run-inputs.ts'

/** A list that names teams and nothing else: nobody is on it, as Grant keeps no teams yet. */
export const namesTeamsOnly = ({ roles, users, groups }: Action['guards']['run']) =>
    groups.length > 0 && roles.length === 0 && users.length === 0

const listed = (names: Iterable<string>) => [...names].map((name) => `\`${name}\``).join(', ')

/** `executorKinds` is what the server can run; without it no kind is refused. */
export function* unavailableIssues(
    config: ProjectConfig,
    executorKinds?: ReadonlySet<ExecutorKind>
): Generator<ConfigIssue> {
    const inputTypes = INPUT_TYPES.filter(inputTypeSupported)
    const unavailable = (path: Segment[], why: { message: string; words: Words }, severity?: 'warning') =>
        configIssue(config, 'CFG-506', path, why, undefined, severity)
    const lead = (feature: string) => `${feature} isn’t available in this version.`
    // The lists some run cannot do without: an approval is asked for there whatever rules and hours say.
    const needed = new Set(
        config.actions.flatMap((action) =>
            actionPlaces(config, action)
                .filter((environment) => runApprovalRequirement(action, environment, false).required > 0)
                .map((environment) => approverList(action, environment))
        )
    )
    // Said where it is written, though nothing may ask for an approval today: a rule or the hours can.
    const teamApprovers = (list: Action['guards']['approve'], path: Segment[]) => {
        const never = needed.has(list)
        const then = never
            ? 'Nobody could approve from this list'
            : 'A run that needs an approval from this list would be refused'
        const why = said('CFG-506.team_approvers', {
            params: { never: never ? 'yes' : 'no' },
            message: `${lead('Approving as a member of a team')} ${then}: add a project role or a verified email to it, or remove the list.`
        })

        return unavailable([...path, 'groups'], why, never ? undefined : 'warning')
    }

    for (const [e, environment] of config.environments.entries()) {
        const { approvers } = environment.policies.approvals

        if (approvers && namesTeamsOnly(approvers)) {
            yield teamApprovers(approvers, ['environments', e, 'policies', 'approvals', 'approvers'])
        }
    }

    for (const [a, action] of config.actions.entries()) {
        const at = (...path: Segment[]): Segment[] => ['actions', a, ...path]
        const { kind } = action.executor

        if (executorKinds && !executorKinds.has(kind)) {
            const why = said('CFG-506.executor', {
                params: { kind, kinds: [...executorKinds] },
                message: `${lead(`The executor \`${kind}\``)} Choose one of these: ${listed(executorKinds)}.`
            })

            yield unavailable(at('executor', 'kind'), why)
        }

        for (const [i, input] of action.inputs.entries()) {
            // One with a condition may not be shown: a run that shows it is refused, and the others run.
            const some = input.visibleWhen !== null
            const { type } = input
            const shown = some ? ('yes' as const) : ('no' as const)
            const ofFeature = (feature: string, instead: string) =>
                `${lead(feature)} ${some ? 'A run that shows this input is refused. ' : ''}${instead}`
            const ofInput = (path: Segment[], why: { message: string; words: Words }) =>
                unavailable(at('inputs', i, ...path), why, some ? 'warning' : undefined)

            if (input.options?.remote) {
                const remote = 'Loading options from a URL (`options.remote`)'

                yield ofInput(
                    ['options', 'remote'],
                    takesOptions(type)
                        ? said('CFG-506.options_remote', {
                              params: { some: shown },
                              message: ofFeature(remote, 'List the options in `options.static` instead.')
                          })
                        : said('CFG-506.options_untaken', {
                              params: { some: shown, type },
                              message: ofFeature(
                                  remote,
                                  `An input of type \`${type}\` takes no options: remove \`options\`, or make the input a \`select\` or \`multiselect\` that lists them in \`options.static\`.`
                              )
                          })
                )
            }
            if (!inputTypeSupported(type)) {
                const feature = `An input of type \`${type}\``

                yield ofInput(
                    ['type'],
                    type === 'secret'
                        ? said('CFG-506.input_secret', {
                              params: { some: shown, type },
                              message: ofFeature(
                                  feature,
                                  'Remove the input. Do not take a secret in a text input: what is typed into one is kept with the run and shown.'
                              )
                          })
                        : said('CFG-506.input_type', {
                              params: { some: shown, type, types: inputTypes },
                              message: ofFeature(
                                  feature,
                                  `Use one of these types: ${listed(inputTypes)}, or remove the input.`
                              )
                          })
                )
            }
        }

        if (namesTeamsOnly(action.guards.run)) {
            const why = said('CFG-506.team_run', {
                message: `${lead('Running an action as a member of a team')} Nobody could run this one: add a project role or a verified email to who may run it.`
            })

            yield unavailable(at('guards', 'run', 'groups'), why)
        }

        const { approve } = action.guards

        if (approve && namesTeamsOnly(approve)) yield teamApprovers(approve, at('guards', 'approve'))
    }
}
