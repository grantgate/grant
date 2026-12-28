// SPDX-License-Identifier: Apache-2.0
// The id of an action (04 D-04.2): runs, rules and addresses go by it, so it changes only while nothing does.

import { RESERVED_SLUGS, slug } from '@grantgate/config-model'
import { actionsOf, capital, listed, mayName, namersUnread, referrers } from './action-facts.ts'
import { keyOf } from './draft-document.ts'

type Action = Record<string, unknown>

/** Why `id` cannot be the action's, or undefined where it can. */
export function idProblem(id: string, action: Action, document: unknown, published: unknown) {
    if (!slug.safeParse(id).success) {
        return 'Use lower-case letters, digits and hyphens, starting with a letter; at most 40.'
    }
    if ((RESERVED_SLUGS as readonly string[]).includes(id)) return `“${id}” is reserved. Choose another.`
    if (actionsOf(document).some((each) => keyOf(each) !== keyOf(action) && each.id === id)) {
        return 'Another action has this id.'
    }
    if (id !== action.id && actionsOf(published).some((each) => each.id === id)) {
        return 'The published configuration has an action with this id. Choose another.'
    }
    return undefined
}

const NAMED = { rule: 'the rule', card: 'the card for', route: 'the route' }

/** Why the action keeps the id it has, or undefined where it may be changed. */
export function idHeld(action: Action, document: unknown, published: unknown) {
    const others = actionsOf(document).filter((each) => keyOf(each) !== keyOf(action))
    // Of two with one id, as a merge may leave, the other stays for what names it.
    if (others.some((each) => each.id === action.id)) return undefined
    if (actionsOf(published).some((each) => each.id === action.id)) {
        return 'Its runs go by this id, so it stays once published.'
    }

    const names = referrers(document, String(action.id)).map((each) => `${NAMED[each.kind]} ${each.name}`)
    if (!names.length) {
        const unread = namersUnread(document)

        return unread.length ? `${mayName(unread)}, and it stays while that is so.` : undefined
    }
    const one = names.length === 1

    return `${capital(listed(names))} ${one ? 'names' : 'name'} it, so it stays while ${one ? 'that does' : 'they do'}.`
}
