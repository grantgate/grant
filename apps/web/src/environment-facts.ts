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
import { inShownOrder, moved } from './action-facts.ts'
import { idFor } from './action-new.ts'
import { isItemList, isObject, keyOf, member } from './draft-document.ts'
import { environmentOf, GUARD_DEFAULTS } from './guard-facts.ts'

export type Item = Record<string, unknown>

/** What is written where a text belongs. The JSON page can save anything there, which no page may trip on. */
export const textOf = (value: unknown) => (typeof value === 'string' ? value : '')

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

const count = (value: unknown) => (Array.isArray(value) ? value.length : 0)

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
        weekly: count(member(environment.policies, 'freeze')),
        dates: ahead(member(environment.policies, 'freezeDates'), now),
        hours: !isObject(hours)
            ? null
            : member(hours, 'outside') === 'require_approval'
              ? 'approval'
              : 'closed'
    } as const
}
