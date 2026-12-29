// SPDX-License-Identifier: Apache-2.0
// The names to offer in a box of a card: those that hold something on the sample's card of the same event, so
// that nothing is offered that a card of it never has. `card-sample.test.ts` holds the sample to `core`.

import { isObject } from './draft-document.ts'

/** Lists a text is made of by joining them. */
const JOINED = ['recommendations', 'run.approvedBy', 'approval.approvers']
/** `event` holds again what the others do, for routes; a card has no use of it beside them. */
const LEFT_OUT = ['event', 'release.deployments']

/** By namespace, in the order the card has them. */
export function cardNames(context: Readonly<Record<string, unknown>>) {
    const under = (value: unknown, path: string): string[] => {
        if (LEFT_OUT.includes(path)) return []
        if (JOINED.includes(path)) return [`${path} | join`]
        if (value === null || value === undefined || Array.isArray(value)) return []
        if (!isObject(value) || value instanceof Date) return [path]

        return Object.entries(value).flatMap(([key, each]) => under(each, `${path}.${key}`))
    }

    return Object.entries(context)
        .map(([namespace, value]) => ({ namespace, names: under(value, namespace) }))
        .filter(({ names }) => names.length > 0)
}

/** What one entry of each source of a list holds, for the line each is written as. */
export function entryNames(lists: object | undefined) {
    const named = Object.entries(lists ?? {}).map(([source, entries]) => {
        // One entry may hold what another does not, as a change without a pull request.
        const held = Object.assign({}, ...(entries as object[])) as Record<string, unknown>

        return [
            source,
            Object.entries(held).map(([key, value]) => `item.${key}${Array.isArray(value) ? ' | join' : ''}`)
        ]
    })

    return { ...Object.fromEntries(named), custom: ['item.value'] } as Record<string, string[]>
}
