// SPDX-License-Identifier: Apache-2.0
// The id of an action (04 D-04.2): runs, rules and addresses go by it, so it changes only while nothing does.

import { RESERVED_SLUGS, slug } from '@grantgate/config-model'
import { actionsOf, type NamersKind, namersUnread, type Referrer, referrers } from './action-facts.ts'
import { keyOf } from './draft-document.ts'

type Action = Record<string, unknown>

/** Why `id` cannot be the action's, as a key and the data its words need. */
export type IdProblem =
    | { key: 'idFormat' }
    | { key: 'idReserved'; values: { id: string } }
    | { key: 'idTaken' }
    | { key: 'idPublished' }

/** Why `id` cannot be the action's, or undefined where it can. */
export function idProblem(
    id: string,
    action: Action,
    document: unknown,
    published: unknown
): IdProblem | undefined {
    if (!slug.safeParse(id).success) return { key: 'idFormat' }
    if ((RESERVED_SLUGS as readonly string[]).includes(id)) return { key: 'idReserved', values: { id } }
    if (actionsOf(document).some((each) => keyOf(each) !== keyOf(action) && each.id === id)) {
        return { key: 'idTaken' }
    }
    if (id !== action.id && actionsOf(published).some((each) => each.id === id)) {
        return { key: 'idPublished' }
    }
    return undefined
}

/** Why the action keeps the id it has, as a key and the data its words need. */
export type IdHeld =
    | { key: 'idHeldPublished' }
    | { key: 'idHeldUnread'; unread: readonly NamersKind[] }
    | { key: 'idHeldNamed'; names: readonly Referrer[]; one: boolean }

/** Why the action keeps the id it has, or undefined where it may be changed. */
export function idHeld(action: Action, document: unknown, published: unknown): IdHeld | undefined {
    const others = actionsOf(document).filter((each) => keyOf(each) !== keyOf(action))
    // Of two with one id, as a merge may leave, the other stays for what names it.
    if (others.some((each) => each.id === action.id)) return undefined
    if (actionsOf(published).some((each) => each.id === action.id)) return { key: 'idHeldPublished' }

    const names = referrers(document, String(action.id))
    if (!names.length) {
        const unread = namersUnread(document)

        return unread.length ? { key: 'idHeldUnread', unread } : undefined
    }

    return { key: 'idHeldNamed', names, one: names.length === 1 }
}
