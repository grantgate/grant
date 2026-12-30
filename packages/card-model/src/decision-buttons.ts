// SPDX-License-Identifier: Apache-2.0
// The buttons of a card that asks for approval (05 D-05.10). Nothing is decided in chat, where a platform may
// not say who pressed: each button is a link to the run's page, where the person signs in and decides.
// Opening one, or fetching it for a preview, changes nothing.

import { strings } from './i18n.ts'
import type { ActionItem, Locale, RenderedButton } from './types.ts'

type Intent = 'approve' | 'reject' | 'cancel'

export interface Decidable {
    /** The run's page, as the card links to it. */
    page: string
    locale: Locale
    /** The run's own: a button listed for another action or environment is none of this run's. */
    actionId: string
    environmentId: string | null
    /** What the run's page would still take: both votes, only a rejection, or neither. Cancelling is apart. */
    votes: 'both' | 'reject' | 'none'
}

export function decisionButtons({ page, locale, actionId, environmentId, votes }: Decidable) {
    const labels = strings(locale).decide
    const button = (intent: Intent): RenderedButton => ({
        label: labels[intent],
        style: intent === 'approve' ? 'primary' : 'default',
        recommended: false,
        payload: null,
        url: `${page}${page.includes('?') ? '&' : '?'}intent=${intent}`
    })
    const takes = (op: Intent) =>
        op === 'cancel' || votes === 'both' || (op === 'reject' && votes === 'reject')
    const auto = (['approve', 'reject'] as const).filter(takes).map(button)

    /** A button a template lists by hand, which may be the one to cancel. */
    const resolve = (item: ActionItem) => {
        const { op } = item

        if (op !== 'approve' && op !== 'reject' && op !== 'cancel') return undefined
        if (!takes(op)) return undefined
        if (item.actionId !== undefined && item.actionId !== actionId) return undefined
        if (item.environmentId !== undefined && item.environmentId !== environmentId) return undefined

        return button(op)
    }

    return { auto, resolve }
}
