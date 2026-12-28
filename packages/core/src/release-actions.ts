// SPDX-License-Identifier: Apache-2.0
// What a release can be run with, judged as run start judges it (.plan/08 §4.9, 12 §13.2): what its cards
// suggest and offer.

import {
    type ActionItem,
    elide,
    graphemeLength,
    type RenderedButton,
    truncate,
    VALUE_LIMITS
} from '@grantgate/card-model'
import type { Action, Environment, ProjectConfig } from '@grantgate/config-model'
import { UNRECORDED_RELEASE_FACTS } from '@grantgate/config-model'
import type { WorkBudget } from '@grantgate/expression'
import {
    type ActionRuleEffects,
    actionAvailability,
    actionRuleVersion,
    blockedByRules,
    evaluateActionRules,
    ruleEffectsFor,
    type SharedAnswers
} from './action-rules.ts'
import { type CalendarState, calendarAt } from './calendar.ts'
import type { ReleaseRecord } from './ports.ts'
import { type CardProject, projectNamespace, releaseNamespace } from './release-card.ts'
import { runApprovalRequirement } from './run-approval-policy.ts'
import { newWorkBudget } from './work-budget.ts'

/** What `visibleWhen` and the project rules read for a release in an environment at `now` (07 §8). */
export function runRuleContext({
    release,
    config,
    project,
    environment,
    calendar,
    now
}: {
    release: ReleaseRecord
    config: ProjectConfig
    project: CardProject
    environment: Environment | null
    calendar: CalendarState
    now: Date
}) {
    const { commit, version, authors, changes, changesTruncated, ...releaseFields } = releaseNamespace(
        release,
        config
    )
    // Grant cannot tell a list it was told nothing of from a list of nothing, and says neither: what takes it
    // fails, as for a fact not recorded, so what a rule holds stays held (07 D-07.4). A comparison with it
    // answers instead, so a condition that guards something asks for null first: publishing warns of one.
    const listed = changes.length > 0
    // Do not interpret unavailable history as an empty history, including in CEL presence checks.
    return {
        unavailableReleaseFacts: UNRECORDED_RELEASE_FACTS,
        release: {
            ...Object.fromEntries(
                Object.entries(releaseFields).filter(([key]) => !UNRECORDED_RELEASE_FACTS.has(key))
            ),
            type: release.releaseTypeId,
            status: release.status,
            revision: BigInt(release.revision),
            version: actionRuleVersion(version),
            // Whole numbers of CEL, as revision is: a rule may add them up.
            authors:
                authors.length > 0
                    ? authors.map((author) => ({ ...author, commits: BigInt(author.commits) }))
                    : null,
            changes: listed
                ? changes.map((change) => ({ ...change, pr: change.pr === null ? null : BigInt(change.pr) }))
                : null,
            changesTruncated: listed ? changesTruncated : null,
            commit: { sha: commit.sha, shortSha: commit.shortSha, branch: commit.branch }
        },
        project: projectNamespace({ ...project, slug: config.project.slug }, config),
        environment: environment && {
            id: environment.id,
            name: environment.name,
            order: BigInt(environment.order ?? config.environments.indexOf(environment)),
            protected: environment.protected,
            frozen: calendar.frozen,
            freezeReason: calendar.freezeReason,
            locked: false,
            lockReason: null,
            // True where there are no business hours (07 §4.3).
            withinBusinessHours: calendar.withinBusinessHours ?? true
        },
        now
    }
}

/**
 * Whether one approval is asked for beside the guards: by a rule, or outside business hours that let a run
 * be asked for (`require_approval`). Other hours hold a run back altogether, which is judged before this.
 */
export const asksApproval = (effects: ActionRuleEffects, calendar: CalendarState) =>
    effects.requiresApproval ||
    (calendar.withinBusinessHours === false && calendar.outsideHoursPolicy === 'require_approval')

/** Environments and actions as they are listed: by `order`, and as the document has them where it says none. */
export const inOrder = <Item extends { order?: number | undefined }>(items: readonly Item[]) =>
    [...items].sort((left, right) => (left.order ?? 0) - (right.order ?? 0))

/**
 * The places the project's actions run for a release, its environments in their order and then none, each
 * with its calendar and rules read at `now`. They are one unit of work: they share its budget and what was
 * answered of conditions that read no environment, to be handed on to whoever asks more of a place.
 */
export function releasePlaces({
    release,
    config,
    project,
    now,
    calendarNow = now,
    work = newWorkBudget()
}: {
    release: ReleaseRecord
    config: ProjectConfig
    project: CardProject
    now: Date
    /** When the calendars are read, where not at `now`: a run is held to them by the database's clock. */
    calendarNow?: Date
    work?: WorkBudget
}) {
    const environments = inOrder(config.environments)
    // An action with no environments runs in none.
    const places = config.actions.some(({ availability }) => availability.environments.length === 0)
        ? [...environments, null]
        : environments

    // One release at one moment: only the environment differs from place to place.
    const shared: SharedAnswers = new Map()

    return places.flatMap((environment) => {
        const calendar = calendarAt(environment, calendarNow, config.project.timezone)

        // Rules may read the calendar: where it cannot be read, nothing is suggested or offered.
        if (calendar.kind !== 'known') return []

        const context = runRuleContext({
            release,
            config,
            project,
            environment,
            calendar: calendar.state,
            now
        })
        const asking = { work, shared, here: new Map() as SharedAnswers }
        const rules = evaluateActionRules(config.rules, context, asking)

        return [{ environment, calendar: calendar.state, context, rules, asking }]
    })
}

export type ReleasePlaces = ReturnType<typeof releasePlaces>

/**
 * Each action that can be run in a place, those its rules block or hide among them, in the order of the
 * configuration: with what the rules say of it, and the approvals a run of it would wait for. So is one whose
 * own condition could not be evaluated, with why as `unevaluable`; one whose condition says no is not.
 */
export function placeActions(
    actions: readonly Action[],
    { environment, calendar, context, rules, asking }: ReleasePlaces[number]
) {
    return inOrder(actions).flatMap((action) => {
        const available = actionAvailability(action, context, asking)
        if (!available.visible && !available.expressionError) return []
        const effects = ruleEffectsFor(rules, action.id)
        const { required } = runApprovalRequirement(action, environment, asksApproval(effects, calendar))
        const unevaluable = available.visible ? undefined : available

        return [{ action, effects, blocked: blockedByRules(effects), approvals: required, unevaluable }]
    })
}

const SEPARATOR = ' · '
/** The least of an action's label kept beside a long environment name. */
const ACTION_ROOM = 8

type Cut = (text: string, limit: number) => string

const cutEnd: Cut = (text, limit) => truncate(text, limit).text

/**
 * A label in what a button holds. The environment's name tells two buttons of one action apart, so the
 * action's label gives way first; a name that leaves it almost nothing is cut too, in its middle.
 */
function fitted(
    action: string,
    environment: string | null,
    cut: Cut,
    limit: number = VALUE_LIMITS.buttonLabel
) {
    if (environment === null) return cut(action, limit)

    const room = limit - SEPARATOR.length
    const name = elide(environment, room - Math.min(graphemeLength(action), ACTION_ROOM))

    return `${cut(action, room - graphemeLength(name))}${SEPARATOR}${name}`
}

/** The buttons' labels, no two of which read the same unless their words in full do. */
function buttonLabels(words: ReadonlyArray<{ action: string; environment: string | null }>) {
    const full = words.map(({ action, environment }) => `${action}${SEPARATOR}${environment}`)
    /** Whether a button of other words reads as the one at `at` does. */
    const alike = (labels: readonly string[], at: number) =>
        labels.some((label, other) => label === labels[at] && full[other] !== full[at])
    const ends = words.map(({ action, environment }) => fitted(action, environment, cutEnd))
    // Names that differ at their end stay apart when the middle is what is left out.
    const middles = words.map(({ action, environment }, at) =>
        alike(ends, at) ? fitted(action, environment, elide) : (ends[at] as string)
    )

    return words.map(({ action, environment }, at) => {
        if (!alike(middles, at)) return middles[at] as string

        // Cut alike whatever is left out: the button's place on the card tells them apart.
        const place = ` ${at + 1}`

        return `${fitted(action, environment, elide, VALUE_LIMITS.buttonLabel - place.length)}${place}`
    })
}

/**
 * The buttons of a release's card (08 §4.9): one for each action in each environment it can be run in at
 * `now`, the recommended ones first. Everyone in a space sees the same card, so who may press one is not
 * judged here, and nor is a freeze or closed business hours, which may be over by the time it is pressed:
 * each is judged when the press is confirmed.
 */
export function releaseButtons({
    release,
    config,
    project,
    now,
    revision,
    work,
    places = releasePlaces({ release, config, project, now, work })
}: {
    release: ReleaseRecord
    config: ProjectConfig
    project: CardProject
    now: Date
    /** The published revision's number, carried in the buttons (08 §9.1). */
    revision: number
    /** What the conditions may take together, where `places` are not given. */
    work?: WorkBudget
    /** releasePlaces() of the same release, config, project and `now`, where the caller has them. */
    places?: ReleasePlaces
}) {
    const offered = places.flatMap((place) =>
        placeActions(config.actions, place).flatMap(
            ({ action, effects, blocked, approvals, unevaluable }) => {
                // A card has no room to say why, so it has no button for what cannot be run.
                if (blocked || unevaluable) return []
                const { environment } = place

                return [{ action, environment, recommended: effects.recommended, approval: approvals > 0 }]
            }
        )
    )

    offered.sort((left, right) => Number(right.recommended) - Number(left.recommended))

    const labels = buttonLabels(
        offered.map(({ action, environment }) => {
            // The environment is named only where the card has the action for more than one.
            const several = offered.filter((other) => other.action === action).length > 1

            return { action: action.label, environment: environment && several ? environment.name : null }
        })
    )

    const auto = offered.map(({ action, environment, recommended, approval }, at): RenderedButton => {
        return {
            label: labels[at] as string,
            style: recommended && action.style !== 'danger' ? 'primary' : action.style,
            recommended,
            payload: {
                op: approval ? 'request' : 'run',
                releaseId: release.id,
                releaseRevision: release.revision,
                actionId: action.id,
                ...(environment && { environmentId: environment.id }),
                rev: revision
            },
            url: null
        }
    })

    /** A button a template lists by hand: the one above for it, if there is one. */
    const resolve = ({ op, actionId, environmentId }: ActionItem) => {
        const environments = config.actions.find(({ id }) => id === actionId)?.availability.environments

        if ((op !== 'run' && op !== 'request') || !environments) return undefined
        // An item naming no environment means the action's only one, never one of several.
        if (environmentId === undefined && environments.length > 1) return undefined

        const wanted = environmentId ?? environments[0]

        return auto.find(({ payload }) => payload?.actionId === actionId && payload?.environmentId === wanted)
    }

    return { auto, resolve }
}
