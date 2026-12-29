// SPDX-License-Identifier: Apache-2.0
// Writing a card of the project's own, from Grant's (04 §12), and going back: both ask first.

import { Button, WarnIcon } from '@grantgate/ui'
import { Fragment, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
    type CardScope,
    canPost,
    cardFor,
    cardInForce,
    channelName,
    type PostedEvent,
    scopeOf
} from '../card-facts.ts'
import { sampleLocale } from '../card-sample.ts'
import { Dialog } from '../dialog.tsx'
import { keyOf } from '../draft-document.ts'
import { textOf } from '../environment-facts.ts'
import { HelpBox } from '../help-button.tsx'
import { useScopeWords } from './card-scope.tsx'

type Item = Record<string, unknown>

/** Asks which messages the new card is for; `scopes` are those that would be used here. */
export function WriteCard({
    event,
    scopes,
    channel,
    cards,
    channels,
    types,
    onWrite,
    onClose
}: {
    event: PostedEvent
    scopes: CardScope[]
    channel: Item | undefined
    cards: Item[]
    channels: Item[]
    /** The ids of the project's release types. */
    types: string[]
    onWrite: (card: Item) => void
    onClose: () => void
}) {
    const { t } = useTranslation('build')
    const words = useScopeWords()
    const name = useId()
    const [chosen, setChosen] = useState(0)
    const locale = sampleLocale(channel)
    const scope = scopes[chosen] ?? scopes[0]
    // Written for every channel, the words are posted to those of the other language too.
    const others =
        scope?.channel === null
            ? channels.filter((each) => {
                  if (!canPost(each) || sampleLocale(each) === locale) return false
                  const written = cardFor(event, scope, locale)
                  const asked = scope.types.length ? scope.types : types.length ? types : [null]

                  return asked.some(
                      (type) =>
                          cardInForce([...cards, written], event, textOf(each.id) || null, type) === written
                  )
              })
            : []

    return (
        <Dialog
            title={t('cards.writeTitle')}
            onClose={onClose}
            actions={
                <>
                    <Button onClick={onClose}>{t('cards.cancel')}</Button>
                    <Button
                        variant="main"
                        disabled={!scope}
                        onClick={() => scope && onWrite(cardFor(event, scope, locale))}
                    >
                        {t('cards.write')}
                    </Button>
                </>
            }
        >
            <p>{t(locale === 'th' ? 'cards.writeBodyThai' : 'cards.writeBodyEnglish')}</p>
            <HelpBox topic="card.releaseTypes" name={t('cards.writeFor')}>
                <fieldset className="space-y-2">
                    <legend className="label">{t('cards.writeFor')}</legend>
                    {scopes.map((each, at) => (
                        <label key={`${each.channel} ${each.types.join()}`} className="check">
                            <input
                                type="radio"
                                name={name}
                                checked={each === scope}
                                onChange={() => setChosen(at)}
                            />
                            <span>{words(each)}</span>
                        </label>
                    ))}
                </fieldset>
            </HelpBox>
            {others.length > 0 && (
                <p className="fault fault--care" role="status">
                    <WarnIcon />
                    <span>
                        {t('cards.writeAlsoGets')}{' '}
                        {others.map((each, at) => (
                            <Fragment key={keyOf(each)}>
                                {at > 0 && t('list.comma')}
                                <bdi>{channelName(each)}</bdi>
                            </Fragment>
                        ))}
                    </span>
                </p>
            )}
        </Dialog>
    )
}

/** Asks before a card of the project is taken away, and says which is used in its place. */
export function RemoveCard({
    cards,
    card,
    channel,
    type,
    onRemove,
    onClose
}: {
    cards: Item[]
    card: Item
    /** The ids chosen on the page, by which the card in its place is told. */
    channel: string | null
    type: string | null
    onRemove: () => void
    onClose: () => void
}) {
    const { t } = useTranslation('build')
    const words = useScopeWords()
    const event = card.event as PostedEvent
    const used = cardInForce(cards, event, channel, type) === card
    const next = cardInForce(
        cards.filter((each) => each !== card),
        event,
        channel,
        type
    )
    const scope = next && scopeOf(next)

    return (
        <Dialog
            title={t('cards.removeTitle')}
            onClose={onClose}
            actions={
                <>
                    <Button onClick={onClose}>{t('cards.cancel')}</Button>
                    <Button variant="danger-main" onClick={onRemove}>
                        {t('cards.remove')}
                    </Button>
                </>
            }
        >
            <p>{t('cards.removeBody')}</p>
            <p>
                {!used
                    ? t('cards.removeUnused')
                    : scope
                      ? t('cards.removeThenYours', { scope: words(scope) })
                      : t('cards.removeThenGrants')}
            </p>
        </Dialog>
    )
}
