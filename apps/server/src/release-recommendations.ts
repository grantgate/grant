// SPDX-License-Identifier: Apache-2.0
// What a release's card says its rules recommend (.plan/08 §6.2): one for each environment at most, judged
// as run start judges, so a card never names an action that a press would be refused for by a rule or by
// the action's availability.

import type { ProjectConfig } from '@grantgate/config-model'
import {
    type ActionRuleEffects,
    type CardRecommendation,
    type DeploymentRun,
    offeredEffects,
    type ReleasePlaces,
    type ReleaseRecord,
    releasePlaces
} from '@grantgate/core'
import type { ProjectRow } from '@grantgate/db'

/** Why the rules recommend an action, in the words of the first that does. */
export const recommendationReason = ({ reasons }: ActionRuleEffects, actionId: string) =>
    reasons.find(({ outcomes }) => outcomes.recommend === actionId)?.reason ?? null

export function releaseRecommendations({
    release,
    config,
    project,
    now,
    deploymentRuns,
    places = releasePlaces({ release, config, project, now, deploymentRuns })
}: {
    release: ReleaseRecord
    config: ProjectConfig
    project: ProjectRow
    now: Date
    /** The release's runs that count (`listDeploymentRuns`). */
    deploymentRuns: readonly DeploymentRun[]
    /** releasePlaces() of the same release, config, project and `now`, where the caller has them. */
    places?: ReleasePlaces
}): CardRecommendation[] {
    return places.flatMap(({ environment, context, rules, asking }) => {
        const action = config.actions.find(({ id }) => id === rules.recommendedActionId)
        const effects = action && offeredEffects(action, context, rules, asking)

        if (!action || !effects) return []

        return {
            name: environment ? `${action.label} · ${environment.name}` : action.label,
            actionId: action.id,
            actionLabel: action.label,
            environmentId: environment?.id ?? null,
            environmentName: environment?.name ?? null,
            reason: recommendationReason(effects, action.id)
        }
    })
}
