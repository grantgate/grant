// SPDX-License-Identifier: Apache-2.0
// The words of what a run asks before it starts, and of what may ask for more, for the builder pages.

import type { TFunction } from 'i18next'
import type { GuardAsk } from './action-facts.ts'

/** The shapes a row's sentence takes. */
export type RowKey =
    | 'rowOnAfter'
    | 'rowOnAfterMore'
    | 'rowOnNobody'
    | 'rowOnNobodyThough'
    | 'rowOnUnknown'
    | 'rowNoPlaceAfter'
    | 'rowNoPlaceAfterMore'
    | 'rowNoPlaceNobody'
    | 'rowNoPlaceNobodyThough'

/**
 * The key of a row's whole sentence, by what it has to say: a place that is there to be named, a place chosen
 * and not there, or none at all; something asked before a run, and something that may ask for more.
 */
export function rowKeyOf({
    places,
    unknown,
    asks,
    others
}: {
    /** A place chosen is in the document, to be named. */
    places: boolean
    /** A place chosen is named although it is not in the document. */
    unknown: boolean
    /** Something has to be asked before a run. */
    asks: boolean
    /** A rule or business hours may ask for more. */
    others: boolean
}): RowKey {
    if (!places) {
        if (unknown) return 'rowOnUnknown'
        if (!asks) return others ? 'rowNoPlaceNobodyThough' : 'rowNoPlaceNobody'

        return others ? 'rowNoPlaceAfterMore' : 'rowNoPlaceAfter'
    }
    if (!asks) return others ? 'rowOnNobodyThough' : 'rowOnNobody'

    return others ? 'rowOnAfterMore' : 'rowOnAfter'
}

const join = (words: readonly string[], other: string, last: string) =>
    words.length > 1 ? `${words.slice(0, -1).join(other)}${last}${words.at(-1)}` : (words[0] ?? '')

export function askText(asks: readonly GuardAsk[], t: TFunction<'build'>) {
    const said = (ask: GuardAsk) => {
        const parts = [
            ask.confirm && t(ask.confirm === 'typed' ? 'actions.asksVerbTyped' : 'actions.asksVerbDialog'),
            ask.passkey && t('actions.asksVerbPasskey'),
            ask.approvals > 0 && t('actions.asksVerbApproval', { count: ask.approvals })
        ].filter((part): part is string => !!part)
        const words = join(parts, t('actions.asksJoinOther'), t('actions.asksJoinLast'))

        return ask.on
            ? t('actions.asksOn', {
                  what: words,
                  places: join(ask.on, t('actions.placesJoinOther'), t('actions.placesJoinLast'))
              })
            : words
    }

    return asks.map(said).filter(Boolean).join(t('actions.asksAndAfter'))
}

export const alsoText = (keys: readonly ('rule' | 'hours')[], t: TFunction<'build'>) =>
    keys.map((key) => t(key === 'rule' ? 'actions.alsoRule' : 'actions.alsoHours')).join(t('actions.listOr'))
