// SPDX-License-Identifier: Apache-2.0
// What a card of the project is written for, in words.

import { useTranslation } from 'react-i18next'
import { type CardScope, channelName, itemsAt } from '../card-facts.ts'
import { textOf } from '../environment-facts.ts'
import { useBuilder } from './configure.tsx'

/** One sentence for each shape of a scope, with channels and release types by name. */
export function useScopeWords() {
    const { t, i18n } = useTranslation('build')
    const { document: draft } = useBuilder()
    const named = (list: string, id: string) => {
        const item = itemsAt(draft, list).find((each) => each.id === id)

        return (item && (list === 'channels' ? channelName(item) : textOf(item.name))) || id
    }

    return ({ channel, types }: CardScope) => {
        const values = {
            channel: named('channels', channel ?? ''),
            types: new Intl.ListFormat(i18n.language).format(types.map((id) => named('releaseTypes', id)))
        }

        if (channel === null) return types.length ? t('cards.forTypes', values) : t('cards.forAll')

        return types.length ? t('cards.forBoth', values) : t('cards.forChannel', values)
    }
}
