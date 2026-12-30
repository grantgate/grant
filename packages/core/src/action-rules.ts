// SPDX-License-Identifier: Apache-2.0
// Pure action availability and ordered project rules (.plan/03 §8.1 and §9, 07 §8, 12 §13.2).

import { type Action, type ReleaseStatus, type Rule, ruleApplies } from '@grantgate/config-model'
import {
    conditionsOn,
    ExpressionError,
    evaluateCondition,
    render,
    type WorkBudget
} from '@grantgate/expression'
import { said, type Words } from '@grantgate/words'
import type { releaseNamespace } from './release-card.ts'
import { newWorkBudget } from './work-budget.ts'

/** The caller supplies the current release and policy facts, and a single time for the whole evaluation. */
export interface ActionRuleContext {
    project: { timezone?: string | null } & Record<string, unknown>
    release: { type: string; status: ReleaseStatus } & Record<string, unknown>
    environment: ({ id: string } & Record<string, unknown>) | null
    now: Date
    /** Facts not yet resolved, as opposed to facts known to be absent. */
    unavailableReleaseFacts?: ReadonlySet<string>
}

/** Convert normalized release versions to CEL integers for action conditions. */
export function actionRuleVersion(version: ReturnType<typeof releaseNamespace>['version']) {
    const int = (value: number | null) => (value === null ? null : BigInt(value))
    return {
        raw: version.raw,
        scheme: version.scheme,
        major: int(version.major),
        minor: int(version.minor),
        patch: int(version.patch),
        prerelease: version.prerelease,
        build: version.build
    }
}

/** What a user reads where the conditions together took more than one unit of work may. */
export const TOO_MUCH_TOGETHER =
    'The conditions of this configuration together take too much for this release.'

/** A value over a size limit, as a user reads of it: what is wrong, and what to do where there is something. */
export interface TooLarge {
    words: string
    /** What is too large, as `words` names it. */
    field: string
    /** Only of a value of the release, which can be sent smaller. */
    advice?: string
}

/** What a user reads where a value is over a size limit, so that no condition can be read. */
export const tooLargeToRead = (path: string): TooLarge => {
    const parts = path.split('.')
    // A route reads the release under `event`.
    const at = parts[0] === 'event' ? 1 : 0

    if (parts[at] !== 'release') {
        const words = `A value the conditions are given is too large for them to be read: \`${path}\`.`

        return { words, field: path }
    }

    // A custom field has the key that the configuration chose. What is under it is the release's own data.
    const named = (parts[at + 1] === 'fields' ? parts.slice(0, at + 3) : parts).join('.')

    return {
        words: `Something in this release is too large for the conditions to be read: \`${named}\`.`,
        field: named,
        advice: 'Send less in it when the release is announced.'
    }
}

/** The same in one piece, with `so` saying what came of it. */
export const tooLargeSaid = ({ words, advice }: TooLarge, so?: string) =>
    [words, so, advice].filter(Boolean).join(' ')

export type ActionAvailability =
    | { visible: true }
    | {
          visible: false
          reason: 'AVAILABILITY' | 'VISIBLE_WHEN'
          expressionError?: string
          /** What is to be said besides the code. */
          detail?: typeof TOO_MUCH_TOGETHER
          /** What is to be said where it is a value that is at fault, and not the condition. */
          tooLarge?: TooLarge
      }

/**
 * The release as a template writes it. A condition reads null for a list Grant was told none of
 * (`runRuleContext`); a template writes such a list as empty.
 */
export const writtenRelease = <Release extends Record<string, unknown>>(release: Release) => ({
    ...release,
    authors: release.authors ?? [],
    changes: release.changes ?? [],
    changesTruncated: release.changesTruncated ?? false
})

/**
 * What conditions answered for one release at one moment, in contexts that differ in their environment only.
 * One that reads no environment answers the same in each, so it is asked once.
 */
export type SharedAnswers = Map<string, { holds: boolean } | { error: ExpressionError }>

/** What the conditions of one unit of work are asked with. */
export interface Asking {
    /** What they may take together. Left out, the call has a budget of its own. */
    work?: WorkBudget
    /** What was answered already, for places that differ in their environment only. */
    shared?: SharedAnswers
    /** What was answered already of this one place: what reads its environment is kept here. */
    here?: SharedAnswers
}

/** What `ask` answers of `source`; `key` says what else than the environment it is asked about. */
function answered({ shared, here }: Asking, key: string, source: string, ask: () => boolean) {
    // Nothing but the environment differs, and a condition reaches it by that name alone: one with the name
    // anywhere in its text is asked at every place, whether or not it is the environment that it means.
    const kept = source.includes('environment') ? here : shared

    if (!kept) return ask()

    let answer = kept.get(`${key}\u0000${source}`)

    if (!answer) {
        try {
            answer = { holds: ask() }
        } catch (error) {
            if (!(error instanceof ExpressionError)) throw error

            answer = { error }
        }
        kept.set(`${key}\u0000${source}`, answer)
    }

    if ('error' in answer) throw answer.error

    return answer.holds
}

const activationOf = ({ project, release, environment, now }: ActionRuleContext) => ({
    project,
    release,
    environment,
    now
})

/** Treat both lookups and presence checks of unavailable facts as evaluation errors. */
function actionConditionActivation<T extends { release: Record<string, unknown> }>(
    activation: T,
    unavailable: ReadonlySet<string> | undefined
): T {
    if (!unavailable?.size) return activation

    const refuse = (path: string) => {
        if (unavailable.has(path)) throw new ExpressionError('EXP-200', 'Release fact not available')
    }
    const wrap = (record: Record<string, unknown>, prefix: string): Record<string, unknown> =>
        new Proxy(record, {
            get(target, key, receiver) {
                const value = Reflect.get(target, key, receiver)
                if (typeof key !== 'string') return value
                const path = `${prefix}${key}`
                refuse(path)
                return value &&
                    typeof value === 'object' &&
                    [...unavailable].some((fact) => fact.startsWith(`${path}.`))
                    ? wrap(value, `${path}.`)
                    : value
            },
            getOwnPropertyDescriptor(target, key) {
                if (typeof key === 'string') refuse(`${prefix}${key}`)
                return Reflect.getOwnPropertyDescriptor(target, key)
            }
        })
    return { ...activation, release: wrap(activation.release, '') }
}

/**
 * Whether an action is there for releases of this type in this place, whatever their status. An empty
 * environment list means an action without an environment, not every environment.
 */
export function coversActionTarget(
    { availability }: Pick<Action, 'availability'>,
    releaseType: string,
    environmentId: string | null
): boolean {
    return (
        availability.releaseTypes.includes(releaseType) &&
        (environmentId === null
            ? availability.environments.length === 0
            : availability.environments.includes(environmentId))
    )
}

export function matchesActionTarget(
    action: Pick<Action, 'availability'>,
    releaseType: string,
    releaseStatus: ReleaseStatus,
    environmentId: string | null
): boolean {
    return (
        action.availability.releaseStatuses.includes(releaseStatus) &&
        coversActionTarget(action, releaseType, environmentId)
    )
}

export function actionAvailability(
    action: Action,
    context: ActionRuleContext,
    asking: Asking = {}
): ActionAvailability {
    const { work = newWorkBudget() } = asking
    const { release, environment } = context
    const availability = action.availability
    if (!matchesActionTarget(action, release.type, release.status, environment?.id ?? null)) {
        return { visible: false, reason: 'AVAILABILITY' }
    }

    const { visibleWhen } = availability

    if (visibleWhen !== null) {
        const activation = {
            ...activationOf(context),
            action: {
                id: action.id,
                label: action.label,
                style: action.style,
                executorKind: action.executor.kind
            }
        }

        try {
            const holds = answered(asking, `action ${action.id}`, visibleWhen, () =>
                evaluateCondition(
                    visibleWhen,
                    actionConditionActivation(activation, context.unavailableReleaseFacts),
                    'action.visibleWhen',
                    work
                )
            )

            if (!holds) {
                return { visible: false, reason: 'VISIBLE_WHEN' }
            }
        } catch (error) {
            if (!(error instanceof ExpressionError)) throw error

            return {
                visible: false,
                reason: 'VISIBLE_WHEN',
                expressionError: error.code,
                ...(error.together && { detail: TOO_MUCH_TOGETHER }),
                ...(error.oversized !== undefined && { tooLarge: tooLargeToRead(error.oversized) })
            }
        }
    }

    return { visible: true }
}

export interface AppliedActionRule {
    ruleId: string
    reason: string
    /** Of a reason that is Grant's own words, not the writer's. */
    words?: Words
    /** EXP-* code when a condition failed; never includes activation values. */
    expressionError?: string
    /** TPL-* code of a rule that matched and whose reason could not be written: `reason` stands in for it. */
    reasonError?: string
    /** Refused for what all the conditions take together, and not for anything in itself. */
    together?: true
    /** Of {@link ActionAvailability}: the release is at fault, and not the rule. */
    tooLarge?: TooLarge
    outcomes: Readonly<Rule['then']>
}

export interface ActionRules {
    recommendedActionId: string | null
    /** The rule whose recommendation that is. */
    recommendedBy?: string
    /** The first rule that would recommend and found no room: no later one speaks in its place. */
    silencedBy?: string
    /** Matching rules and rules that could not be evaluated, in document order. */
    applied: readonly AppliedActionRule[]
}

const MAX_REASON_LENGTH = 300

/** What is said of a rule whose condition could not be evaluated, in place of its own reason. */
function unevaluableReason(name: string, together: boolean, tooLarge: TooLarge | undefined) {
    const why = together ? TOO_MUCH_TOGETHER : tooLarge?.words
    const text = { reason: `Rule could not be evaluated: ${name}${why ? `. ${why}` : ''}` }
    if (together) return said('rule.unevaluable.too_much', { params: { name }, ...text })
    if (!tooLarge) return said('rule.unevaluable.plain', { params: { name }, ...text })

    const id = tooLarge.advice ? 'too_large_release' : 'too_large_given'

    return said(`rule.unevaluable.${id}`, { params: { name, field: tooLarge.field }, ...text })
}

/** Rules are shared by all viewers: neither the actor nor their submitted inputs are in this context. */
export function evaluateActionRules(
    rules: readonly Rule[],
    context: ActionRuleContext,
    asking: Asking = {}
): ActionRules {
    const { work = newWorkBudget() } = asking
    const activation = activationOf(context)
    const condition = actionConditionActivation(activation, context.unavailableReleaseFacts)
    // A reason is a template.
    const written = { ...activation, release: writtenRelease(activation.release) }
    // Every rule is asked of the same facts.
    const holds = conditionsOn(condition, 'rule.when', work)
    let recommendedActionId: string | null = null
    let recommendedBy: string | undefined
    // Set where a rule that would recommend found no room: a later one is not to speak in its place.
    let silencedBy: string | undefined
    const applied: AppliedActionRule[] = []

    for (const rule of rules) {
        if (!ruleApplies(rule, context)) continue

        try {
            if (!answered(asking, 'rule', rule.when, () => holds(rule.when))) continue
        } catch (error) {
            if (!(error instanceof ExpressionError)) throw error

            if (error.together && rule.then.recommend) silencedBy ??= rule.id
            const tooLarge = error.oversized === undefined ? undefined : tooLargeToRead(error.oversized)
            // D-07.4: keep restrictions, but leave an explanation visible where `hide` would conceal it.
            applied.push({
                ruleId: rule.id,
                ...unevaluableReason(rule.name, error.together === true, tooLarge),
                expressionError: error.code,
                ...(error.together && { together: true as const }),
                ...(tooLarge && { tooLarge }),
                outcomes: {
                    disable: [...rule.then.disable, ...rule.then.hide],
                    hide: [],
                    warn: rule.then.warn,
                    requireApproval: rule.then.requireApproval
                }
            })
            continue
        }

        if (silencedBy === undefined && recommendedActionId === null && rule.then.recommend) {
            recommendedActionId = rule.then.recommend
            recommendedBy = rule.id
        }
        const rendered = render(rule.reason, written, {
            context: 'rule.reason',
            target: 'text',
            timezone: context.project.timezone ?? 'UTC'
        })
        const text = typeof rendered.value === 'string' ? rendered.value.trim() : ''
        const reasonError = rendered.error?.code ?? (text.length > MAX_REASON_LENGTH ? 'TPL-132' : undefined)
        applied.push({
            ruleId: rule.id,
            ...(text && !reasonError
                ? { reason: text }
                : said('rule.matched', {
                      params: { name: rule.name },
                      reason: `Rule "${rule.name}" matched`
                  })),
            ...(reasonError && { reasonError }),
            outcomes: rule.then
        })
    }

    return {
        recommendedActionId,
        ...(recommendedBy !== undefined && { recommendedBy }),
        ...(silencedBy !== undefined && { silencedBy }),
        applied
    }
}

export interface ActionRuleEffects {
    visibility: 'available' | 'warned' | 'disabled' | 'hidden'
    recommended: boolean
    requiresApproval: boolean
    /** Every rule affecting this action, even if a stronger outcome already applies. */
    reasons: readonly AppliedActionRule[]
}

/** Approval is independent of visibility. A rule cannot override a stronger restriction from another rule. */
export function ruleEffectsFor(rules: ActionRules, actionId: string): ActionRuleEffects {
    const reasons = rules.applied.filter(
        ({ outcomes }) =>
            [outcomes.hide, outcomes.disable, outcomes.warn, outcomes.requireApproval].some((ids) =>
                ids.includes(actionId)
            ) || outcomes.recommend === actionId
    )
    const has = (outcome: 'hide' | 'disable' | 'warn' | 'requireApproval') =>
        reasons.some(({ outcomes }) => outcomes[outcome].includes(actionId))

    return {
        visibility: has('hide')
            ? 'hidden'
            : has('disable')
              ? 'disabled'
              : has('warn')
                ? 'warned'
                : 'available',
        recommended: rules.recommendedActionId === actionId,
        requiresApproval: has('requireApproval'),
        reasons
    }
}

/** Whether a rule keeps the action from being run: what `disable` and `hide` do. */
export const blockedByRules = ({ visibility }: ActionRuleEffects) =>
    visibility === 'disabled' || visibility === 'hidden'

/** What the rules say of an action that can be run in this context, or undefined when it cannot be. */
export function offeredEffects(
    action: Action,
    context: ActionRuleContext,
    rules: ActionRules,
    asking?: Asking
): ActionRuleEffects | undefined {
    if (!actionAvailability(action, context, asking).visible) return undefined
    const effects = ruleEffectsFor(rules, action.id)
    return blockedByRules(effects) ? undefined : effects
}
