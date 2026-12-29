// SPDX-License-Identifier: Apache-2.0
// What Grant posts in chat (.plan/08, 04 §12): the events it posts a card for, which card it uses for each in
// a channel for a release type, its own or one of the project's, and how the card of the one chosen looks.

import { ErrorIcon, WarnIcon } from '@grantgate/ui'
import { useNavigate, useSearch } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import {
    canPost,
    cardInForce,
    channelName,
    isPosted,
    itemsAt,
    notPosted,
    POSTED_EVENTS,
    type PostedEvent,
    scopeOf,
    unreadableList
} from '../card-facts.ts'
import { keyOf } from '../draft-document.ts'
import { issuesAt, type Located } from '../draft-issues.ts'
import { asWritten, textOf } from '../environment-facts.ts'
import { CardPreview, type Platform } from './card-preview.tsx'
import { useBuilder } from './configure.tsx'

type Item = Record<string, unknown>

const ROUTE = '/projects/$project/configure/cards'

export const EVENT_WORDS = {
    'release.ready': 'cards.releaseReady',
    'release.failed': 'cards.releaseFailed',
    'run.awaiting_approval': 'cards.runAwaiting',
    'run.started': 'cards.runStarted',
    'run.finished': 'cards.runFinished'
} as const satisfies Record<PostedEvent, string>

export function ProjectCards() {
    const { t } = useTranslation('build')
    const { project, document: draft, issues } = useBuilder()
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
    const inForce = (event: PostedEvent) =>
        cardInForce(cards, event, textOf(channel?.id) || null, textOf(type?.id) || null)
    const section = useRef<HTMLElement>(null)
    const heading = useRef<HTMLHeadingElement>(null)
    // A new one for each press, so that a press of the card already shown is answered too.
    const [pressed, setPressed] = useState<{ event: PostedEvent; below: boolean }>()
    const show = (event: PostedEvent) => {
        choose({ event })
        setPressed({ event, below: !window.matchMedia('(min-width: 72rem)').matches })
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
    const unreadable = unreadableList(draft, 'cards')
    const kept = notPosted(cards)

    return (
        <div className="space-y-4">
            <h1 className="title" tabIndex={-1}>
                {t('cards.title')}
            </h1>
            <p className="lede">{t('cards.lede')}</p>
            <Problems issues={issuesAt(issues, ['cards']).filter((issue) => issue.at.length === 1)} />
            <Posting draft={draft} channels={channels} channel={channel} />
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
                <div className="cardstudio">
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
                                                        draft={draft}
                                                        card={card}
                                                        used={card === used}
                                                        issues={issuesAt(issues, [
                                                            'cards',
                                                            { key: keyOf(card) as string }
                                                        ])}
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
                    <section aria-labelledby="card-shown" className="cardshown space-y-4" ref={section}>
                        <h2 className="h" id="card-shown" tabIndex={-1} ref={heading}>
                            {t('cards.shown', { event: t(EVENT_WORDS[shown]) })}
                        </h2>
                        <CardPreview
                            document={draft}
                            project={project}
                            event={shown}
                            card={inForce(shown)}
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

const addressOf = (items: Item[], item: Item) => {
    const id = textOf(item.id)

    return id && items.filter((each) => each.id === id).length === 1 ? id : (keyOf(item) as string)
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
    draft,
    card,
    used,
    issues
}: {
    draft: unknown
    card: Item
    used: boolean
    issues: Located[]
}) {
    const { t, i18n } = useTranslation('build')
    const scope = scopeOf(card)
    const named = (list: string, id: string) => {
        const item = itemsAt(draft, list).find((each) => each.id === id)

        return textOf(item?.name) || id
    }
    const values = scope && {
        channel: <bdi key="channel">{named('channels', scope.channel ?? '')}</bdi>,
        types: (
            <bdi key="types">
                {new Intl.ListFormat(i18n.language).format(
                    scope.types.map((id) => named('releaseTypes', id))
                )}
            </bdi>
        )
    }

    return (
        <li>
            {scope ? (
                <Trans
                    i18nKey={
                        scope.channel === null
                            ? scope.types.length
                                ? 'cards.forTypes'
                                : 'cards.forAll'
                            : scope.types.length
                              ? 'cards.forBoth'
                              : 'cards.forChannel'
                    }
                    ns="build"
                    values={values}
                />
            ) : (
                t('cards.forUnread')
            )}
            {used && <span className="chip chip--off">{t('cards.used')}</span>}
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
            <span lang="en">{issue.message}</span>
        </p>
    ))
}
