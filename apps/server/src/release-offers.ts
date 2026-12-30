// SPDX-License-Identifier: Apache-2.0
// What a release offers, whoever asks (.plan/08 §4.9, 12 §13): for each environment the actions its card
// would offer, as the configuration, the calendar and the rules have them at one moment. Who may press one,
// and what other runs hold back, is not judged here: that is for each read anew.

import { type ColorToken, type Environment, needsStepUp, type ProjectConfig } from '@grantgate/config-model'
import {
    calendarAt,
    type DeploymentRun,
    inOrder,
    matchesActionTarget,
    newWorkBudget,
    placeActions,
    type ReleasePlaces,
    type ReleaseRecord,
    redactSecrets,
    releasePlaces,
    runLocks,
    TOO_MUCH_TOGETHER,
    type TooLarge,
    tooLargeSaid
} from '@grantgate/core'
import type { HoldTarget, ProjectRow } from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import type { z } from 'zod'
import { field } from './link-routes.ts'
import type { releaseActionsAnswer } from './release-action-routes.docs.ts'
import { recommendationReason } from './release-recommendations.ts'
import { calendarHold, confirmationOf, unavailable } from './run-shared.ts'

export type Answer = z.infer<typeof releaseActionsAnswer>
export type Offer = Answer['places'][number]['actions'][number]
export type Blocked = NonNullable<Offer['blocked']>
type Action = ProjectConfig['actions'][number]
type Found = ReturnType<typeof placeActions>[number]

/** What the budget of a read ran out on: it is not judged at all, and is left off a release's page. */
export const starved = ({ effects, unevaluable }: Found) =>
    unevaluable?.detail === TOO_MUCH_TOGETHER || effects.reasons.some(({ together }) => together)

export interface JudgedAction {
    action: Action
    /** The offer but for `blocked`, which also depends on who asks and on other runs. */
    offer: Omit<Offer, 'blocked'>
    /** What refuses everyone: the action's own condition, a rule or the calendar. */
    refused: Blocked | null
    /** What a run of it would have to take. */
    target: HoldTarget
    /** Where its condition could not be evaluated for a value of the release that is too large to read. */
    tooLarge?: TooLarge
}

/** What the configuration says of a place: what its runs have come to is read apart, and not kept with this. */
export type JudgedPlace = Omit<Answer['places'][number], 'actions' | 'lastSucceeded'> & {
    actions: JudgedAction[]
}

/** A rule's reason: whatever its writer, or a fact of the release it repeats, put there. */
function ofRule({ ruleId, reason, words }: { ruleId: string; reason: string; words?: Words }) {
    const shown = redactSecrets(reason)

    // Where something was taken out of the sentence, its parameters would still hold it: they are not sent.
    return { ruleId, reason: shown, ...(words && shown === reason && { words }) }
}

/** What a rule, or more than one, refuses the action with. */
function ruleRefusal(tooLarge: TooLarge | undefined, draft: boolean) {
    if (tooLarge) {
        return said(`run.rule_blocked.${tooLarge.advice ? 'too_large_release' : 'too_large_given'}`, {
            params: { field: tooLarge.field },
            title: 'A project rule blocks this action',
            detail: tooLargeSaid(tooLarge)
        })
    }
    if (draft) {
        return said('run.rule_blocked.draft', {
            title: 'A project rule blocks this action',
            detail: 'Review the matching rules in the draft.'
        })
    }

    return said('run.rule_blocked.ask', {
        title: 'A project rule blocks this action',
        detail: 'Choose another action, or ask a project builder to review the matching rules.'
    })
}

/** What the action's condition, the rules or the calendar of the place refuse everyone with. */
function refusedOf(
    { effects, blocked, unevaluable }: Found,
    { calendar }: ReleasePlaces[number],
    draft: boolean
): Blocked | null {
    if (unevaluable) return { code: 'run.unavailable', ...unavailable(unevaluable, draft) }
    if (blocked) {
        const tooLarge = effects.reasons.find((applied) => applied.tooLarge)?.tooLarge

        return {
            code: 'run.rule_blocked',
            ...ruleRefusal(tooLarge, draft),
            reasons: effects.reasons.map(ofRule)
        }
    }
    const hold = calendarHold(calendar)
    if (!hold) return null
    const { title, ends } = hold

    return {
        code: 'run.freeze_active',
        ...(ends
            ? said('run.freeze_active.frozen', {
                  title,
                  detail: 'Start the run after the freeze ends. Grant cannot override a freeze yet.'
              })
            : said('run.freeze_active.outside_hours', {
                  title,
                  detail: 'Start the run during the business hours of the environment. Grant cannot override them yet.'
              })),
        // Whatever its writer put there.
        freezeReason: hold.freezeReason && redactSecrets(hold.freezeReason),
        freezeEndsAt: ends?.toISOString() ?? null
    }
}

/** The policies of an environment that keep its calendar from being read, as its builder knows them. */
function unreadPolicies(environment: Environment, now: Date, timezone: string | undefined) {
    const { freeze, freezeDates, businessHours } = environment.policies
    const unread = (only: Partial<Environment['policies']>) => {
        const none = { freeze: [], freezeDates: [], businessHours: null }
        const policies = { ...environment.policies, ...none, ...only }

        return calendarAt({ ...environment, policies }, now, timezone).kind === 'unavailable'
    }

    const ids = (of: readonly { id: string }[]) => of.map(({ id }) => id)

    return {
        freezes: ids(freeze.filter((each) => unread({ freeze: [each] }))),
        dates: ids(freezeDates.filter((each) => unread({ freezeDates: [each] }))),
        hours: businessHours !== null && businessHours !== undefined && unread({ businessHours })
    }
}

/** Why nothing can be run in an environment whose calendar cannot be read. */
function unreadableCalendar(
    environment: Environment,
    { now, timezone, draft }: { now: Date; timezone: string | undefined; draft: boolean }
) {
    const title = 'Calendar policy could not be evaluated'
    if (!draft) {
        return said('run.policy_unavailable.ask', {
            title,
            detail: 'Ask a Grant administrator to check the calendar of the environment, then try again.'
        })
    }
    const { name } = environment
    const { freezes, dates, hours } = unreadPolicies(environment, now, timezone)
    const at = [
        ...freezes.map((id) => `freeze window \`${id}\``),
        ...dates.map((id) => `freeze date \`${id}\``),
        ...(hours ? ['the business hours'] : [])
    ]
    const what = at.length ? at.join(', ') : 'the calendar'
    const text = {
        title,
        detail: `In the draft, ${what} of environment ${name} cannot be read. Correct it there.`
    }
    const ids = [...freezes, ...dates]
    if (ids.length) {
        return said('run.policy_unavailable.draft_items', {
            params: { name, ids, hours: hours ? 'yes' : 'no' },
            ...text
        })
    }

    return said(`run.policy_unavailable.draft_${hours ? 'hours' : 'calendar'}`, { params: { name }, ...text })
}

/** What a run of the action would have to take, where it may not be there to be had. */
function targetOf(action: Action, environment: Environment | null, projectId: string, releaseId: string) {
    const target = { projectId, releaseId, actionId: action.id, environmentId: environment?.id ?? null }
    // A lock by environment has nothing to name without one (CFG-211).
    const byEnvironment = action.lock.scope === 'environment' || action.lock.scope === 'release_environment'
    const locks =
        byEnvironment && !environment
            ? { lockKey: null, envKey: null, envExclusive: false }
            : runLocks(action.lock, target)

    return { actionId: target.actionId, environmentId: target.environmentId, ...locks, rerun: action.rerun }
}

/**
 * The places of the project for a release, its environments in their order and then none, each with the
 * actions that can be offered in it, the recommended first. `now` is what the conditions read, and the
 * calendars are read at `calendarNow`.
 */
export function releaseOffers({
    release,
    config,
    project,
    now,
    calendarNow,
    draft = false,
    deploymentRuns
}: {
    release: ReleaseRecord
    config: ProjectConfig
    project: ProjectRow
    now: Date
    calendarNow: Date
    /** The release's runs that count (`listDeploymentRuns`). */
    deploymentRuns: readonly DeploymentRun[]
    /** Judged for who is writing the configuration: what is wrong with it is theirs to correct. */
    draft?: boolean
}): { places: JudgedPlace[]; incomplete: string | null; incompleteWords?: Words[]; validUntil: number } {
    const work = newWorkBudget()
    const judged = releasePlaces({ release, config, project, now, calendarNow, work, deploymentRuns })
    let omitted = false
    let unsaid = false

    const offerOf = (found: Found, place: ReleasePlaces[number]): JudgedAction => {
        const { action, effects, approvals } = found
        const { environment } = place
        const { confirm, reasonRequired } = confirmationOf(action, environment, effects, release.tag)
        const refused = refusedOf(found, place, draft)
        const recommended = effects.recommended && !found.blocked && !found.unevaluable
        const why = recommended ? recommendationReason(effects, action.id) : null
        const offer: JudgedAction['offer'] = {
            id: action.id,
            label: action.label,
            style: action.style,
            dangerous: action.style === 'danger',
            ...(effects.visibility === 'hidden' && { hidden: true as const }),
            recommended,
            recommendReason: why && redactSecrets(why),
            warnings: effects.reasons.filter(({ outcomes }) => outcomes.warn.includes(action.id)).map(ofRule),
            inputs: action.inputs.map(field),
            confirm,
            reasonRequired,
            stepUp: needsStepUp(action, environment),
            approvalsRequired: approvals
        }

        const tooLarge = found.unevaluable?.tooLarge
        const target = targetOf(action, environment, project.id, release.id)

        return { action, offer, refused, target, ...(tooLarge && { tooLarge }) }
    }
    /**
     * Whether a place shows no recommendation because a rule that may have made one found no room. Such a
     * rule is among no action's reasons where it only recommends.
     */
    const unrecommended = ({ rules }: ReleasePlaces[number]) =>
        rules.recommendedActionId === null &&
        rules.applied.some(
            ({ ruleId, together }) =>
                together && config.rules.some((rule) => rule.id === ruleId && rule.then.recommend)
        )
    const actionsIn = (place: ReleasePlaces[number]) => {
        const listed = placeActions(config.actions, place)
        unsaid ||= listed.length > 0 && unrecommended(place)

        return listed
            .flatMap((found) => {
                // A start has a budget of its own, and may well find the action open.
                const left = starved(found)
                omitted ||= left

                return left ? [] : [offerOf(found, place)]
            })
            .sort((left, right) => Number(right.offer.recommended) - Number(left.offer.recommended))
    }

    const places = [...inOrder(config.environments), null].flatMap((environment): JudgedPlace[] => {
        const place = judged.find((each) => each.environment?.id === environment?.id)
        const actions = place ? actionsIn(place) : []
        // The place with no environment is there only where it has something to show.
        if (!environment) return actions.length ? [{ environment, blocked: null, actions }] : []
        const shown = {
            id: environment.id,
            name: environment.name,
            protected: environment.protected,
            // Where the document gives none, `parseConfig` fills both, though their types say otherwise.
            color: environment.color as ColorToken,
            order: environment.order as number
        }
        // releasePlaces leaves out one whose calendar cannot be read: that matters where something would
        // run in it.
        const unread =
            !place &&
            config.actions.some((action) =>
                matchesActionTarget(action, release.releaseTypeId, release.status, environment.id)
            )
        const at = { now: calendarNow, timezone: config.project.timezone, draft }
        const blocked: JudgedPlace['blocked'] = unread
            ? { code: 'run.policy_unavailable', ...unreadableCalendar(environment, at) }
            : null

        return [{ environment: shown, blocked, actions }]
    })

    const missing = omitted ? 'actions' : unsaid ? 'recommendation' : undefined

    return {
        places,
        ...(missing ? shortOf(missing, draft) : { incomplete: null }),
        // Until when, by the clock the calendars were read at, every one of them answers the same.
        validUntil: Math.min(Number.MAX_SAFE_INTEGER, ...judged.map(({ calendar }) => calendar.validUntil))
    }
}

/** Says that something the conditions found no room for is not there. */
function shortOf(missing: 'actions' | 'recommendation', draft: boolean) {
    const what = missing === 'actions' ? 'Some actions are not shown' : 'A recommendation may be missing'
    const advice = draft ? 'simplify them in the draft' : 'ask a project builder to simplify them'
    const text = { message: `${TOO_MUCH_TOGETHER} ${what}: ${advice}.` }
    const { message, words } = said(`incomplete.${missing}${draft ? '_draft' : ''}`, text)

    return { incomplete: message, incompleteWords: [words] }
}
