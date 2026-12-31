// SPDX-License-Identifier: Apache-2.0
// What Grant posts in chat (.plan/08, 04 §12): the events it posts a card for, which card it uses for each in
// a channel for a release type, its own or one of the project's, and how the card of the one chosen looks.

import { Button, ErrorIcon, WarnIcon } from '@grantgate/ui'
import { useNavigate, useSearch } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import {
    addressOf,
    canPost,
    cardInForce,
    channelName,
    EVENT_WORDS,
    isPosted,
    itemsAt,
    notPosted,
    POSTED_EVENTS,
    type PostedEvent,
    reachOf,
    scopeOf,
    scopesToWrite,
    unreadableList
} from '../card-facts.ts'
import { leftOff } from '../card-sample.ts'
import { keyOf } from '../draft-document.ts'
import { issuesAt, type Located } from '../draft-issues.ts'
import type { DraftWord } from '../draft-saver.ts'
import { asWritten, textOf } from '../environment-facts.ts'
import { HelpButton } from '../help-button.tsx'
import { Finding } from '../said.tsx'
import { CardBlocks, jumpTo } from './card-blocks.tsx'
import { CardMode } from './card-mode.tsx'
import { RemoveCard, WriteCard } from './card-own.tsx'
import { CardPreview, type Platform } from './card-preview.tsx'
import { useScopeWords } from './card-scope.tsx'
import { useBuilder } from './configure.tsx'
import { useFocusNext } from './order-buttons.tsx'

type Item = Record<string, unknown>

const ROUTE = '/projects/$project/configure/cards'

export function ProjectCards() {
    const { t } = useTranslation('build')
    const { project, organization, document: draft, issues, canEdit, edit } = useBuilder()
    const search = useSearch({ from: ROUTE })
    const navigate = useNavigate({ from: ROUTE })
    const cards = itemsAt(draft, 'cards')
    const channels = itemsAt(draft, 'channels')
    // Nothing can be written for a release type without an id, so it is not one to choose.
    const types = itemsAt(draft, 'releaseTypes').filter((each) => textOf(each.id) !== '')
    const channel = picked(channels, search.channel)
    const type = picked(types, search.type)
    const choose = (chosen: {
        event?: string
        channel?: string
        type?: string
        on?: Platform
        release?: string | undefined
    }) => void navigate({ search: { ...search, ...chosen }, replace: true, resetScroll: false })
    const shown: PostedEvent = isPosted(search.event) ? search.event : 'release.ready'
    const channelId = textOf(channel?.id) || null
    const typeId = textOf(type?.id) || null
    const inForce = (event: PostedEvent) => cardInForce(cards, event, channelId, typeId)
    const section = useRef<HTMLElement>(null)
    const heading = useRef<HTMLHeadingElement>(null)
    const focusNext = useFocusNext()
    // A new one for each press, so that a press of the card already shown is answered too.
    const [pressed, setPressed] = useState<{ event: PostedEvent; below: boolean }>()
    const show = (event: PostedEvent) => {
        choose({ event })
        // With the blocks of a card open there is less room beside the list.
        const beside = inForce(event) ? '(min-width: 80rem)' : '(min-width: 72rem)'
        setPressed({ event, below: !window.matchMedia(beside).matches })
    }
    // The press the address has caught up with: the card drawn is then the one pressed.
    const answered = useRef<typeof pressed>(undefined)
    useEffect(() => {
        if (!pressed) return
        if (pressed.event !== shown) {
            // Gone from it by the menu or by Back: what was pressed is over.
            if (answered.current === pressed) setPressed(undefined)
            return
        }
        if (answered.current === pressed) return
        answered.current = pressed
        // Below the list, as on a phone, the card is brought into view and takes the keyboard. Beside it
        // nothing moves, and which card is shown is said.
        if (pressed.below) {
            section.current?.scrollIntoView?.({ block: 'start' })
            heading.current?.focus()
        }
    }, [pressed, shown])
    const [writing, setWriting] = useState(false)
    const [removing, setRemoving] = useState<string>()
    const [refused, setRefused] = useState<DraftWord>()
    const used = inForce(shown)
    const scopes = canEdit ? scopesToWrite(cards, shown, channelId, typeId) : []
    const doomed = cards.find((card) => keyOf(card) === removing)
    const write = (card: Item) => {
        setWriting(false)
        // What opened the dialog is not offered for every card written.
        focusNext(() => heading.current)
        setRefused(edit(['cards'], [...cards, card], 'choice'))
    }
    const remove = () => {
        setRemoving(undefined)
        // What opened the question goes with the card.
        focusNext(() => heading.current)
        setRefused(edit(['cards', { key: removing as string }], undefined, 'choice'))
    }
    const unreadable = unreadableList(draft, 'cards')
    const kept = notPosted(cards)

    return (
        <div className="space-y-4" data-help="cards">
            <div className="helphead">
                <h1 className="title" tabIndex={-1}>
                    {t('cards.title')}
                </h1>
                <HelpButton topic="cards" name={t('cards.title')} />
            </div>
            <p className="lede">{t('cards.lede')}</p>
            <Problems issues={issuesAt(issues, ['cards']).filter((issue) => issue.at.length === 1)} />
            <Posting draft={draft} channels={channels} channel={channel} />
            <Reach draft={draft} channel={channel} event={shown} type={typeId} />
            {(channels.length > 1 || types.length > 1) && (
                <div className="bar">
                    {channels.length > 1 && (
                        <Pick
                            label={t('cards.channel')}
                            items={channels}
                            chosen={channel}
                            name={channelName}
                            onChoose={(at) => choose({ channel: at })}
                        />
                    )}
                    {types.length > 1 && (
                        <Pick
                            label={t('cards.releaseType')}
                            items={types}
                            chosen={type}
                            name={(each) => textOf(each.name) || textOf(each.id)}
                            onChoose={(at) => choose({ type: at, release: undefined })}
                        />
                    )}
                </div>
            )}
            {unreadable ? (
                <p role="alert" className="fault">
                    <ErrorIcon />
                    <span>{t('cards.unreadable')}</span>
                </p>
            ) : (
                <div className={used ? 'cardstudio cardstudio--own' : 'cardstudio'}>
                    <ul className="actrows">
                        {POSTED_EVENTS.map((event) => {
                            const own = cards.filter((card) => card.event === event)
                            const used = inForce(event)

                            return (
                                <li key={event} data-event={event} className="actrow">
                                    <div className="actrow__what">
                                        <h2 className="h">
                                            <button
                                                type="button"
                                                className="cardevent"
                                                aria-pressed={event === shown}
                                                onClick={() => show(event)}
                                            >
                                                {t(EVENT_WORDS[event])}
                                            </button>
                                        </h2>
                                        <p className="actrow__says">
                                            {used ? t('cards.usesYours') : t('cards.usesGrants')}
                                        </p>
                                        {own.length > 0 && (
                                            <ul className="cardentries">
                                                {own.map((card) => (
                                                    <Entry
                                                        key={keyOf(card)}
                                                        card={card}
                                                        used={card === used}
                                                        unplaced={leftOff(draft, card, event)}
                                                        issues={issuesAt(issues, [
                                                            'cards',
                                                            { key: keyOf(card) as string }
                                                        ])}
                                                        onRemove={
                                                            canEdit
                                                                ? () => setRemoving(keyOf(card))
                                                                : undefined
                                                        }
                                                    />
                                                ))}
                                            </ul>
                                        )}
                                    </div>
                                </li>
                            )
                        })}
                    </ul>
                    <p role="status" className="sr-only">
                        {pressed &&
                            !pressed.below &&
                            pressed.event === shown &&
                            t('cards.shown', { event: t(EVENT_WORDS[shown]) })}
                    </p>
                    <section
                        aria-labelledby="card-shown"
                        className="cardshown space-y-4"
                        ref={section}
                        data-help="card.releaseTypes"
                    >
                        <div className="helphead">
                            <h2 className="h" id="card-shown" tabIndex={-1} ref={heading}>
                                {t('cards.shown', { event: t(EVENT_WORDS[shown]) })}
                            </h2>
                            <HelpButton topic="card.releaseTypes" name={t('cards.writeFor')} />
                        </div>
                        <div className={used ? 'cardwork cardwork--own' : 'cardwork'}>
                            <div className="space-y-4">
                                {canEdit && (
                                    <div className="edits">
                                        <div className="flex flex-wrap gap-4">
                                            {/* Over a card of the project it is for a narrower one: a quiet offer. */}
                                            {scopes.length > 0 && (
                                                <Button
                                                    size="s"
                                                    variant={used ? 'quiet' : 'default'}
                                                    onClick={() => setWriting(true)}
                                                >
                                                    {t('cards.writeOwn')}
                                                </Button>
                                            )}
                                            {used && (
                                                <Button
                                                    size="s"
                                                    variant="quiet"
                                                    onClick={() => setRemoving(keyOf(used))}
                                                >
                                                    {t('cards.back')}
                                                </Button>
                                            )}
                                        </div>
                                    </div>
                                )}
                                {refused && (
                                    <p role="alert" className="fault">
                                        <ErrorIcon />
                                        <span>{t(refused)}</span>
                                    </p>
                                )}
                                <CardMode
                                    key={`mode ${keyOf(used) ?? shown}`}
                                    card={used}
                                    event={shown}
                                    channel={channel}
                                />
                                {used && (
                                    <CardBlocks
                                        key={keyOf(used)}
                                        card={used}
                                        sampled={{
                                            document: draft,
                                            project,
                                            orgId: organization,
                                            event: shown,
                                            channel,
                                            type
                                        }}
                                    />
                                )}
                            </div>
                            <section
                                aria-label={t('cards.seen')}
                                className="cardwork__see space-y-4"
                                id="card-seen"
                                tabIndex={-1}
                            >
                                {used && <h3 className="h">{t('cards.seen')}</h3>}
                                {used && (
                                    <button
                                        type="button"
                                        className="cardjump"
                                        onClick={() => jumpTo('card-blocks')}
                                    >
                                        {t('cards.toBlocks')}
                                    </button>
                                )}
                                <CardPreview
                                    document={draft}
                                    project={project}
                                    orgId={organization}
                                    event={shown}
                                    card={used}
                                    channel={channel}
                                    type={type}
                                    platform={
                                        search.on === 'slack' || search.on === 'google_chat'
                                            ? search.on
                                            : channel?.kind === 'slack'
                                              ? 'slack'
                                              : 'google_chat'
                                    }
                                    onPlatform={(on) => choose({ on })}
                                    chosen={search.release}
                                    onChoose={(release) => choose({ release })}
                                />
                            </section>
                        </div>
                    </section>
                </div>
            )}
            {!unreadable && kept.length > 0 && (
                <section aria-labelledby="cards-kept" className="space-y-2">
                    <h2 className="h" id="cards-kept">
                        {t('cards.keptTitle')}
                    </h2>
                    <p className="soft">{t('cards.keptBody')}</p>
                    <ul>
                        {kept.map((card) => (
                            <li key={keyOf(card)}>
                                {card.event === 'environment.frozen' ? (
                                    t('cards.environmentFrozen')
                                ) : (
                                    <code>{asWritten(card.event) || t('cards.noEvent')}</code>
                                )}
                                <Problems
                                    issues={issuesAt(issues, ['cards', { key: keyOf(card) as string }])}
                                />
                            </li>
                        ))}
                    </ul>
                </section>
            )}
            {/* Last on the page: what spaces it sets the margin of all but the last, and a dialog needs its own. */}
            {writing && scopes.length > 0 && (
                <WriteCard
                    event={shown}
                    scopes={scopes}
                    channel={channel}
                    cards={cards}
                    channels={channels}
                    types={types.map((each) => textOf(each.id))}
                    onWrite={write}
                    onClose={() => setWriting(false)}
                />
            )}
            {doomed && canEdit && (
                <RemoveCard
                    cards={cards}
                    card={doomed}
                    channel={channelId}
                    type={typeId}
                    onRemove={remove}
                    onClose={() => setRemoving(undefined)}
                />
            )}
        </div>
    )
}

/** Why no card reaches chat, where none does. */
function Posting({
    draft,
    channels,
    channel
}: {
    draft: unknown
    channels: Item[]
    channel: Item | undefined
}) {
    const { t } = useTranslation('build')
    // Written as something else, they are not to be said to be missing.
    if (unreadableList(draft, 'channels')) return null

    const words =
        channels.length === 0 ? (
            t('cards.noChannel')
        ) : !channels.some(canPost) ? (
            t('cards.noPostable')
        ) : channel && !canPost(channel) ? (
            <Trans
                i18nKey="cards.notThisChannel"
                ns="build"
                values={{ channel: <bdi key="channel">{channelName(channel)}</bdi> }}
            />
        ) : undefined

    return (
        words && (
            <p className="fault fault--care">
                <WarnIcon />
                <span>{words}</span>
            </p>
        )
    )
}

/** The item the address names, by its id, or by its key where no id tells it from another. */
const picked = (items: Item[], at: string | undefined) =>
    items.find((each) => keyOf(each) === at) ?? items.find((each) => each.id === at) ?? items[0]

/** How anything comes to the chosen channel, where Grant can post to it at all. */
function Reach({
    draft,
    channel,
    event,
    type
}: {
    draft: unknown
    channel: Item | undefined
    event: PostedEvent
    type: string | null
}) {
    const { t } = useTranslation('build')
    const reach = channel && canPost(channel) ? reachOf(draft, textOf(channel.id), event, type) : undefined

    if (reach === 'default') return <p className="soft small">{t('cards.isDefault')}</p>
    if (reach !== 'nothing' && reach !== 'other') return null

    return (
        <p className="fault fault--care">
            <WarnIcon />
            <span>
                <Trans
                    i18nKey={reach === 'other' ? 'cards.reachesOtherOnly' : 'cards.reachesNothing'}
                    ns="build"
                    values={{ channel: <bdi key="channel">{channelName(channel as Item)}</bdi> }}
                />
            </span>
        </p>
    )
}

function Pick({
    label,
    items,
    chosen,
    name,
    onChoose
}: {
    label: string
    items: Item[]
    chosen: Item | undefined
    name: (item: Item) => string
    /** Given what the address is to say of the one chosen. */
    onChoose: (at: string) => void
}) {
    const { t } = useTranslation('build')

    return (
        <label className="pick">
            <span className="text-ink-soft">{label}</span>
            <select
                value={keyOf(chosen)}
                onChange={(event) =>
                    onChoose(
                        addressOf(items, items.find((each) => keyOf(each) === event.target.value) as Item)
                    )
                }
            >
                {items.map((item) => (
                    <option key={keyOf(item)} value={keyOf(item)}>
                        {name(item) || t('cards.unnamed')}
                    </option>
                ))}
            </select>
        </label>
    )
}

/** One card of the project: what it is written for, whether it is the one used here, and what is wrong. */
function Entry({
    card,
    used,
    unplaced,
    issues,
    onRemove
}: {
    card: Item
    used: boolean
    /** A button chosen on it is left off for want of an environment. */
    unplaced: boolean
    issues: Located[]
    /** Undefined for who may not change it. */
    onRemove: (() => void) | undefined
}) {
    const { t } = useTranslation('build')
    const words = useScopeWords()
    const scope = scopeOf(card)
    const said = scope ? words(scope) : t('cards.forUnread')

    return (
        <li>
            <bdi>{said}</bdi>
            {used && <span className="chip chip--off">{t('cards.used')}</span>}
            {onRemove && (
                <Button
                    size="s"
                    variant="quiet"
                    className="edits"
                    aria-label={t('cards.removeLabel', { scope: said })}
                    onClick={onRemove}
                >
                    {t('cards.remove')}
                </Button>
            )}
            {/* Said under its message, so that it is seen without opening it; the check says it itself. */}
            {unplaced && !issues.some(({ code }) => code === 'CARD-110') && (
                <p className="fault fault--care">
                    <WarnIcon />
                    <span>{t('cards.buttonLeftOff')}</span>
                </p>
            )}
            <Problems issues={issues} />
        </li>
    )
}

/** What publishing says of a card, in its words: there is no field of it here to say it at. */
function Problems({ issues }: { issues: Located[] }) {
    return issues.map((issue) => (
        <p
            key={`${issue.code} ${issue.at.length} ${issue.pointer.join('/')} ${issue.message}`}
            className={issue.severity === 'error' ? 'fault' : 'fault fault--care'}
        >
            {issue.severity === 'error' ? <ErrorIcon /> : <WarnIcon />}
            <span>
                <Finding issue={issue} />
            </span>
        </p>
    ))
}
