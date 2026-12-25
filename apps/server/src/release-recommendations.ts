// SPDX-License-Identifier: Apache-2.0
// What a release's card says its rules recommend (.plan/08 §6.2): one for each environment at most, judged
// as run start judges, so a card never names an action that a press would be refused for by a rule or by
// the action's availability.

import type { ProjectConfig } from '@grantgate/config-model'
import { type CardRecommendation, offeredEffects, type ReleaseRecord, releasePlaces } from '@grantgate/core'
import type { ProjectRow } from '@grantgate/db'

export function releaseRecommendations({
    release,
    config,
    project,
    now
}: {
    release: ReleaseRecord
    config: ProjectConfig
    project: ProjectRow
    now: Date
}): CardRecommendation[] {
    return releasePlaces({ release, config, project, now }).flatMap(({ environment, context, rules }) => {
        const action = config.actions.find(({ id }) => id === rules.recommendedActionId)
        const effects = action && offeredEffects(action, context, rules)

        if (!action || !effects) return []

        return {
            name: environment ? `${action.label} · ${environment.name}` : action.label,
            actionId: action.id,
            actionLabel: action.label,
            environmentId: environment?.id ?? null,
            environmentName: environment?.name ?? null,
            reason: effects.reasons.find(({ outcomes }) => outcomes.recommend === action.id)?.reason ?? null
        }
    })
}
