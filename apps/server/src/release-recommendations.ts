// SPDX-License-Identifier: Apache-2.0
// What a release's card says its rules recommend (.plan/08 §6.2): one for each environment at most, judged
// as run start judges, so a card never names an action that a press would be refused for by a rule or by
// the action's availability.

import type { ProjectConfig } from '@grantgate/config-model'
import {
    actionAvailability,
    type CardRecommendation,
    calendarAt,
    evaluateActionRules,
    type ReleaseRecord,
    ruleEffectsFor
} from '@grantgate/core'
import type { ProjectRow } from '@grantgate/db'
import { runRuleContext } from './run-shared.ts'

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
    const environments = config.environments
        .map((environment, index) => ({ environment, order: environment.order ?? index }))
        .sort((left, right) => left.order - right.order)
        .map(({ environment }) => environment)
    // An action that runs in no environment is recommended without one.
    const places = config.actions.some(({ availability }) => availability.environments.length === 0)
        ? [...environments, null]
        : environments

    return places.flatMap((environment) => {
        const calendar = calendarAt(environment, now, config.project.timezone)

        // Rules may read the calendar: where it cannot be read, nothing is recommended.
        if (calendar.kind !== 'known') return []

        const context = runRuleContext({
            release,
            config,
            project,
            environment,
            calendar: calendar.state,
            now
        })
        const rules = evaluateActionRules(config.rules, context)
        const action = config.actions.find(({ id }) => id === rules.recommendedActionId)

        if (!action || !actionAvailability(action, context).visible) return []

        const { visibility, reasons } = ruleEffectsFor(rules, action.id)

        if (visibility === 'hidden' || visibility === 'disabled') return []

        return {
            name: environment ? `${action.label} · ${environment.name}` : action.label,
            actionId: action.id,
            actionLabel: action.label,
            environmentId: environment?.id ?? null,
            environmentName: environment?.name ?? null,
            reason: reasons.find(({ outcomes }) => outcomes.recommend === action.id)?.reason ?? null
        }
    })
}
