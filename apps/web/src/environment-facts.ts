// SPDX-License-Identifier: Apache-2.0
// What the builder says of the environments of a document (04 §7), and the changes it makes to their list.
// The document is a draft: any part of it may be missing, or of the wrong shape.

import {
    COLOR_TOKENS,
    type ColorToken,
    ENVIRONMENT_COLORS,
    needsStepUp,
    runApprovalRequirement
} from '@grantgate/config-model'
import { comparesWith, hasButton, inShownOrder, moved, strings } from './action-facts.ts'
import { idFor } from './action-new.ts'
import { isItemList, isObject, keyOf, member } from './draft-document.ts'
import { weeklyOf } from './freeze-facts.ts'
import { environmentOf, GUARD_DEFAULTS } from './guard-facts.ts'

export type Item = Record<string, unknown>

/** What is written where a text belongs. The JSON page can save anything there, which no page may trip on. */
export const textOf = (value: unknown) => (typeof value === 'string' ? value : '')

/** A value as it is written, to be shown where it is not what the model takes. */
export const asWritten = (value: unknown) =>
    typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value)

export const environmentItems = (document: unknown): Item[] => {
    const list = member(document, 'environments')

    return isItemList(list) ? list : []
}

/** As publishing orders them: by `order`, and by the place in the list where that says nothing. */
export const orderedEnvironments = (document: unknown) => inShownOrder(environmentItems(document))

/** The colour it has, which where none is written is the one publishing gives by its place in the list. */
export const colorOf = (environment: Item, list: readonly Item[]): string =>
    textOf(environment.color) ||
    (ENVIRONMENT_COLORS[Math.min(list.indexOf(environment), ENVIRONMENT_COLORS.length - 1)] as string)

export const knownColor = (color: string): ColorToken | undefined =>
    (COLOR_TOKENS as readonly string[]).includes(color) ? (color as ColorToken) : undefined

/**
 * The list with one environment a place further up or down, or null where there is no further. A colour that
 * was only the one of its place is written for the two that trade, so that each keeps its own.
 */
export function movedEnvironments(list: readonly Item[], key: string, by: -1 | 1) {
    const shown = inShownOrder(list)
    const from = shown.findIndex((each) => keyOf(each) === key)
    const pair = [shown[from], shown[from + by]]
    if (!pair[0] || !pair[1]) return null

    const colored = list.map((each) =>
        pair.includes(each) && each.color === undefined ? { ...each, color: colorOf(each, list) } : each
    )

    return moved(colored, key, by)
}

const MAX_ORDER = 999

/** The environment to put at the end of the list, under an id made from its name. */
export function newEnvironment(
    name: string,
    color: ColorToken,
    list: readonly Item[],
    others: readonly Item[] = []
) {
    // With places written anywhere, one without would stand where its place in the list says.
    const places = list.map((each, at) => (typeof each.order === 'number' ? each.order : at))
    const order = list.some((each) => typeof each.order === 'number')
        ? Math.min(Math.max(...places) + 1, MAX_ORDER)
        : undefined

    return {
        id: idFor(name, [...list, ...others], 'environment'),
        name,
        color,
        ...(order !== undefined && { order })
    }
}

export const PRESET_ENVIRONMENTS = [
    { id: 'development', name: 'Development', color: 'cyan' },
    { id: 'staging', name: 'Staging', color: 'yellow' },
    { id: 'production', name: 'Production', color: 'orange', protected: true }
] as const

/** Each weekly window as words can say it, where more than its cron does, and the zone written for it. */
const weekliesOf = (value: unknown) =>
    Array.isArray(value)
        ? value.map((each) => ({
              words: weeklyOf(member(each, 'cron'), member(each, 'duration')),
              zone: textOf(member(each, 'timezone'))
          }))
        : []

/** The ranges of dates that are not over at `now`; one that does not say when it ends counts as set. */
const ahead = (value: unknown, now: number) =>
    Array.isArray(value)
        ? value.filter((each) => !(Date.parse(textOf(member(each, 'end'))) <= now)).length
        : 0

/** What an environment gives by itself where nothing is written: publishing writes just this (03 §6). */
const itself = (guarded: boolean) => ({ required: guarded ? 1 : 0, stepUp: guarded })

/**
 * The environment with protection put on or taken off. A value that only said what the old state gives by
 * itself goes with it: publishing writes one into every environment, and it would hold the new state back.
 * What is published is written again where it chose more than its own state gave, or where it says what the
 * new state gives, so that nothing counts as changed.
 */
export function withProtection(environment: Item, published: Item | undefined, protect: boolean): Item {
    const was = itself(environment.protected === true)
    const now = itself(protect)
    const next: Item = { ...environment }
    // Left out where that says the same, unless it is published so.
    if (protect || published?.protected === false) next.protected = protect
    else delete next.protected

    const policies = environment.policies === undefined ? {} : environment.policies
    if (!isObject(policies)) return next
    const follow = (holder: Item, name: 'required' | 'stepUp', live: unknown) => {
        if (holder[name] !== undefined && holder[name] !== was[name]) return
        const said = member(live, name)
        const given = itself(published?.protected === true)[name]
        const chose = holder[name] !== undefined && said !== undefined && said !== given
        if (chose || said === now[name]) holder[name] = said
        else delete holder[name]
    }
    const after: Item = { ...policies }
    const live = published?.policies
    follow(after, 'stepUp', live)
    const approvals = after.approvals === undefined ? {} : after.approvals
    if (isObject(approvals)) {
        const held: Item = { ...approvals }
        follow(held, 'required', member(live, 'approvals'))
        if (Object.keys(held).length || isObject(member(live, 'approvals'))) after.approvals = held
        else delete after.approvals
    }
    if (Object.keys(after).length || isObject(live)) next.policies = after
    else delete next.policies

    return next
}

/** What a press of the Protected switch may change. */
const SWITCHED = [['protected'], ['policies', 'approvals', 'required'], ['policies', 'stepUp']]

const fieldAt = (item: unknown, path: readonly string[]) => path.reduce<unknown>(member, item)

/** `holder` with the value at `path`, and without the parts that leaves empty and `was` did not have. */
function put(holder: Item, [name = '', ...rest]: readonly string[], value: unknown, was: unknown): Item {
    const next = { ...holder }
    if (!rest.length) {
        if (value === undefined) delete next[name]
        else next[name] = value

        return next
    }
    const inner = next[name] === undefined ? {} : next[name]
    if (!isObject(inner)) return next
    const made = put(inner, rest, value, member(was, name))
    if (Object.keys(made).length || member(was, name) !== undefined) next[name] = made
    else delete next[name]

    return next
}

/**
 * The way back from a press of the switch, which turned `before` into `after`: what it changed is put as it was,
 * where it is still as the press left it, and the rest of what stands there now is left alone. Undefined where
 * pressing now is no way back.
 */
export function switchedBack(before: Item, after: Item, now: Item, protect: boolean): Item | undefined {
    if ((before.protected === true) !== protect || now.protected !== after.protected) return undefined

    return SWITCHED.reduce(
        (item, path) =>
            fieldAt(now, path) === fieldAt(after, path)
                ? put(item, path, fieldAt(before, path), before)
                : item,
        now
    )
}

/** How a run there opens, by the rules the server judges it by; an action or a rule may ask for more. */
export function opensWith(environment: Item, now = Date.now()) {
    const place = environmentOf({
        id: textOf(environment.id),
        name: textOf(environment.name),
        color: 'gray',
        protected: environment.protected === true,
        policies: environment.policies
    })
    const action = { guards: GUARD_DEFAULTS }
    const hours = member(environment.policies, 'businessHours')

    return {
        approvals: runApprovalRequirement(action, place, false).required,
        passkey: needsStepUp(action, place),
        weekly: weekliesOf(member(environment.policies, 'freeze')),
        dates: ahead(member(environment.policies, 'freezeDates'), now),
        hours: !isObject(hours)
            ? null
            : member(hours, 'outside') === 'require_approval'
              ? 'approval'
              : 'closed'
    } as const
}

/** What names an environment, and so keeps it from being removed. */
export type EnvironmentUse =
    | { kind: 'action' | 'input' | 'condition'; action: Item }
    | { kind: 'rule'; item: Item }
    | { kind: 'route'; item: Item }
    | { kind: 'card'; event: string | undefined }

const itemsAt = (value: unknown, name: string): Item[] => {
    const list = member(value, name)

    return isItemList(list) ? list : []
}
/** Whether a condition reads what a release has deployed there: publishing knows no such name once it goes. */
const deployed = (condition: unknown, id: string) => {
    const at = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const map = '(?<![\\w.])(?:event\\.)?release\\.deployments'

    return (
        typeof condition === 'string' &&
        [`${map}\\.${at}(?![\\w-])`, `${map}\\s*\\[\\s*["']${at}["']`, `["']${at}["']\\s+in\\s+${map}`].some(
            (pattern) => new RegExp(pattern).test(condition)
        )
    )
}
/**
 * Whether a condition reads where a release has succeeded and has this id as a text: removed, the id is
 * never among those, so a rule that waits for it would hold for good.
 */
const awaited = (condition: unknown, id: string) =>
    typeof condition === 'string' &&
    /(?<![\w.])(?:event\.)?release(?:\.|\s*\[\s*["'])succeededEnvironments(?![\w-])/.test(condition) &&
    [`'${id}'`, `"${id}"`].some((text) => condition.includes(text))
/** A condition that compares a run's or an event's environment with this id, or asks where a release is. */
const names = (condition: unknown, id: string) =>
    comparesWith(condition, `(?<![\\w.])(?:event\\.)?environment(?:\\.id|\\[\\s*["']id["']\\s*\\])`, id) ||
    deployed(condition, id) ||
    awaited(condition, id)

/**
 * What names the environment: the references `config-model` checks, the buttons of cards, and the conditions
 * that compare a run's environment with its id.
 */
export function environmentUses(document: unknown, id: string): EnvironmentUse[] {
    const lists = (value: unknown) => strings(value).includes(id)
    const actions = itemsAt(document, 'actions').flatMap((action): EnvironmentUse[] => {
        const availability = action.availability
        const inputs = itemsAt(action, 'inputs')
        const found: EnvironmentUse[] = []
        if (lists(member(availability, 'environments'))) found.push({ kind: 'action', action })
        const filtered = inputs.some((input) =>
            ['environments', 'deployedTo'].some((each) => lists(member(input.filter, each)))
        )
        if (filtered) found.push({ kind: 'input', action })
        if (
            names(member(availability, 'visibleWhen'), id) ||
            inputs.some((input) => names(input.visibleWhen, id))
        )
            found.push({ kind: 'condition', action })

        return found
    })
    const rules = itemsAt(document, 'rules').filter(
        (rule) => lists(member(rule.appliesTo, 'environments')) || names(rule.when, id)
    )
    const cards = itemsAt(document, 'cards').filter((card) => hasButton(card.blocks, id, 'environmentId'))
    const routes = itemsAt(document, 'routing').filter((route) => names(route.when, id))

    return [
        ...actions,
        ...rules.map((item) => ({ kind: 'rule' as const, item })),
        ...cards.map((card) => ({
            kind: 'card' as const,
            event: typeof card.event === 'string' ? card.event : undefined
        })),
        ...routes.map((item) => ({ kind: 'route' as const, item }))
    ]
}

export type UnreadKind = 'actions' | 'rules' | 'cards' | 'routes'

const readAsList = (value: unknown) => value === undefined || Array.isArray(value)

/** What may name an environment and is written so that it cannot be read for whether it does. */
export function environmentsUnread(document: unknown): UnreadKind[] {
    const unread = (name: string, read: (item: Item) => boolean = () => true) => {
        const list = member(document, name)

        return list !== undefined && !(isItemList(list) && list.every(read))
    }

    return [
        ...(unread('actions', (action) => readAsList(member(action.availability, 'environments')))
            ? (['actions'] as const)
            : []),
        ...(unread('rules', (rule) => readAsList(member(rule.appliesTo, 'environments')))
            ? (['rules'] as const)
            : []),
        ...(unread('cards') ? (['cards'] as const) : []),
        ...(unread('routing') ? (['routes'] as const) : [])
    ]
}
