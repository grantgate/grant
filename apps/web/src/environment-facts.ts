// SPDX-License-Identifier: Apache-2.0
// What the builder says of the environments of a document (04 §7).
// The document is a draft: any part of it may be missing, or of the wrong shape.

import {
    COLOR_TOKENS,
    type ColorToken,
    ENVIRONMENT_COLORS,
    needsStepUp,
    runApprovalRequirement
} from '@grantgate/config-model'
import { inShownOrder } from './action-facts.ts'
import { isItemList, isObject, member } from './draft-document.ts'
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

const count = (value: unknown) => (Array.isArray(value) ? value.length : 0)

/** The ranges of dates that are not over at `now`; one that does not say when it ends counts as set. */
const ahead = (value: unknown, now: number) =>
    Array.isArray(value)
        ? value.filter((each) => !(Date.parse(textOf(member(each, 'end'))) <= now)).length
        : 0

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
