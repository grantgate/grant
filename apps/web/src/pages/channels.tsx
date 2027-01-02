// SPDX-License-Identifier: Apache-2.0
// The chats a project's cards go to (04 §13.1): where each one posts, through which connection, whether
// anything can reach it, and what sends there.

import { LIMITS, NOTIFIER_KINDS } from '@grantgate/config-model'
import { Button, ErrorIcon, PlusIcon, WarnIcon } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { joinNames } from '../builder-words.ts'
import { changed, defaultWritten, type Held, mendWord, newChannel, unshownTarget } from '../channel-edits.ts'
import {
    byWebhook,
    CUT_OFF,
    channelItems,
    connectionOf,
    hearsOf,
    type Reach,
    reachOf,
    routeName
} from '../channel-facts.ts'
import { isItemList, keyOf, member } from '../draft-document.ts'
import { issuesAt } from '../draft-issues.ts'
import { asWritten, type Item, textOf } from '../environment-facts.ts'
import { HelpBox, HelpButton } from '../help-button.tsx'
import { ErrorNote } from '../ui.tsx'
import { ChannelForm } from './channel-form.tsx'
import { RemoveChannel } from './channel-remove.tsx'
import { ChannelRoutes } from './channel-routes.tsx'
import { type Addresses, ChannelTest } from './channel-test.tsx'
import { type Builder, useBuilder } from './configure.tsx'
import { Labelled } from './labelled.tsx'
import { useFocusNext } from './order-buttons.tsx'
import { Problems } from './problems.tsx'
import { RouteTrial } from './route-trial.tsx'
import { secretsKey } from './secret-values.tsx'

/** Where webhook channels post, as the Secrets page knows it: asked only where a test may be offered. */
function useAddresses({ client, organization, project }: Builder, wanted: boolean): Addresses {
    const values = useQuery({
        queryKey: secretsKey(organization, project),
        queryFn: () => client.projectSecrets(project),
        enabled: wanted
    })

    return { data: values.data, reading: wanted && values.isPending }
}

/** The organization's connections, and which kinds of them this server posts cards with. */
function useSenders({ client, organization, project }: Builder) {
    const connections = useQuery({
        queryKey: ['connections', organization, project],
        queryFn: () => client.connections(project)
    })
    const kinds = useQuery({ queryKey: ['executor-kinds', organization], queryFn: client.executorKinds })
    const senders =
        kinds.data &&
        new Set(
            kinds.data.items.flatMap((each) => (each.capabilities.includes('notifier') ? [each.kind] : []))
        )

    return {
        connections: connections.data,
        senders,
        error: connections.error ?? kinds.error,
        again: () => {
            void connections.refetch()
            void kinds.refetch()
        }
    }
}

export function ProjectChannels() {
    const { t } = useTranslation('build')
    const builder = useBuilder()
    const { document: draft, published, canEdit, canConfigure, edit, issues } = builder
    const known = useSenders(builder)
    // The key of the one being changed, or `new`.
    const [open, setOpen] = useState<string | null>(null)
    const [removing, setRemoving] = useState<string | null>(null)
    const table = useRef<HTMLTableElement>(null)
    const heading = useRef<HTMLHeadingElement>(null)
    const focusNext = useFocusNext()
    const written = member(draft, 'channels')
    const unreadable = written !== undefined && !isItemList(written)
    const items = channelItems(draft)
    const whole = issuesAt(issues, ['channels']).filter((issue) => issue.at.length === 1)
    const fallback = member(member(draft, 'project'), 'defaultChannel')
    const chooses = !unreadable && (items.length > 0 || (fallback !== undefined && fallback !== null))
    const ofDefault = issuesAt(issues, ['project', 'defaultChannel'])
    // Where there is a channel to send to, or something that says where to send.
    const routing = member(draft, 'routing')
    const routed = chooses || (Array.isArray(routing) ? routing.length > 0 : routing !== undefined)
    const changing = items.find((each) => keyOf(each) === open)
    const called = (each: Item) => textOf(each.name) || textOf(each.id) || t('channels.unnamed')
    const before = changing && channelItems(published).find((each) => each.id === changing.id)
    const save = (held: Held, opened: Held) => {
        if (!changing) return edit(['channels'], [...items, newChannel(held, items)], 'choice')

        return edit(['channels', { key: open as string }], changed(changing, opened, held, before), 'choice')
    }
    const doomed = items.find((each) => keyOf(each) === removing)
    // A test card is for who configures the project; nothing is sent of one that is archived.
    const tests = canConfigure && !builder.archived
    const addresses = useAddresses(builder, tests && !builder.stopped && items.some(byWebhook))
    // Not offered where the row says the channel cannot be sent to.
    const testable = (channel: Item) =>
        known.connections &&
        known.senders &&
        !CUT_OFF.includes(reachOf(channel, known.connections, known.senders))
    const remove = (key: string) => {
        const at = items.findIndex((each) => keyOf(each) === key)
        // The remove button that is in its place then, or in the last one's; the heading where none is left.
        focusNext(() => {
            const left = [...(table.current?.querySelectorAll<HTMLElement>('[data-remove]') ?? [])]
            return left[Math.min(at, left.length - 1)] ?? heading.current
        })
        edit(['channels', { key }], undefined, 'choice')
    }

    return (
        <div className="space-y-4" data-help="channels">
            <div className="toolbar">
                <div className="helphead">
                    <h1 className="title" ref={heading} tabIndex={-1}>
                        {t('channels.title')}
                    </h1>
                    <HelpButton topic="channels" name={t('channels.title')} />
                </div>
                {canEdit && !unreadable && (
                    <Button
                        variant="main"
                        className="edits"
                        disabled={!known.connections || !known.senders || items.length >= LIMITS.channels}
                        onClick={() => setOpen('new')}
                    >
                        <PlusIcon />
                        {t('channels.add')}
                    </Button>
                )}
            </div>
            <p className="lede">{t('channels.lede')}</p>
            {canEdit && <p className="soft phone-only">{t('channels.phoneOnly')}</p>}
            {canEdit && items.length >= LIMITS.channels && (
                <p className="soft">{t('channels.full', { count: LIMITS.channels })}</p>
            )}
            {whole.length > 0 && <Problems found={whole} />}
            {!chooses && ofDefault.length > 0 && <Problems found={ofDefault} />}
            {known.error && (
                <ErrorNote error={known.error}>
                    <button type="button" className="underline" onClick={known.again}>
                        {t('channels.tryAgain')}
                    </button>
                </ErrorNote>
            )}
            {routed && (
                <ChannelRoutes
                    builder={builder}
                    otherwise={chooses && <Default builder={builder} channels={items} found={ofDefault} />}
                />
            )}
            {routed && <h2 className="h h--l">{t('channels.rooms')}</h2>}
            {unreadable ? (
                <p className="soft">{t('channels.unreadable')}</p>
            ) : items.length === 0 ? (
                <div className="empty">
                    <h2 className="h">{t('channels.none')}</h2>
                    <p>{t('channels.noneBody')}</p>
                </div>
            ) : (
                // It scrolls where the drawer leaves too little room, rather than run under it.
                <div className="relative -mx-1 overflow-x-auto px-1">
                    <table className="ledger" ref={table}>
                        <caption className="sr-only">{t('channels.rooms')}</caption>
                        <thead>
                            <tr>
                                <th scope="col">{t('channels.column.channel')}</th>
                                <th scope="col">{t('channels.column.target')}</th>
                                <th scope="col">{t('channels.column.connection')}</th>
                                <th scope="col">{t('channels.column.hears')}</th>
                                {(canEdit || tests) && (
                                    <th scope="col">
                                        <span className="sr-only">{t('channels.column.do')}</span>
                                    </th>
                                )}
                            </tr>
                        </thead>
                        <tbody>
                            {items.map((channel) => (
                                <Row key={keyOf(channel)} builder={builder} channel={channel} known={known}>
                                    {(canEdit || tests) && (
                                        <td className="ledger__end">
                                            {canEdit && (
                                                <>
                                                    <Button
                                                        variant="quiet"
                                                        size="s"
                                                        className="edits"
                                                        disabled={!known.connections || !known.senders}
                                                        aria-label={t('channels.changeNamed', {
                                                            name: called(channel)
                                                        })}
                                                        onClick={() => setOpen(keyOf(channel) as string)}
                                                    >
                                                        {t('channels.change')}
                                                    </Button>
                                                    <Button
                                                        variant="quiet"
                                                        size="s"
                                                        className="edits"
                                                        data-remove
                                                        aria-label={t('channels.removeNamed', {
                                                            name: called(channel)
                                                        })}
                                                        onClick={() => setRemoving(keyOf(channel) as string)}
                                                    >
                                                        {t('channels.removeButton')}
                                                    </Button>
                                                </>
                                            )}
                                            {tests && testable(channel) && (
                                                <ChannelTest
                                                    builder={builder}
                                                    channel={channel}
                                                    name={called(channel)}
                                                    connectionId={textOf(channel.connection)}
                                                    addresses={addresses}
                                                />
                                            )}
                                        </td>
                                    )}
                                </Row>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
            {canConfigure && routed && <RouteTrial builder={builder} known={known} />}
            {(open === 'new' || changing) && known.connections && known.senders && (
                <ChannelForm
                    channel={changing}
                    others={items.filter((each) => each !== changing).map((each) => textOf(each.name))}
                    connections={known.connections}
                    published={textOf(before?.connection)}
                    senders={known.senders}
                    zone={textOf(member(member(draft, 'project'), 'timezone')) || 'UTC'}
                    found={changing && issuesAt(issues, ['channels', { key: open as string }])}
                    onSave={save}
                    onClose={() => setOpen(null)}
                />
            )}
            {doomed && (
                <RemoveChannel
                    builder={builder}
                    channel={doomed}
                    name={called(doomed)}
                    onClose={() => setRemoving(null)}
                    onRemove={() => {
                        setRemoving(null)
                        remove(removing as string)
                    }}
                />
            )}
        </div>
    )
}

/** The channel that gets what no route takes (03 §11). */
function Default({
    builder,
    channels,
    found
}: {
    builder: Builder
    channels: readonly Item[]
    found: ReturnType<typeof issuesAt>
}) {
    const { t } = useTranslation('build')
    const { document: draft, published, canEdit, edit } = builder
    const written = member(member(draft, 'project'), 'defaultChannel')
    const chosen = written === null ? '' : asWritten(written)
    // Two of one id, as a merge may leave, are one choice.
    const ids = new Map(channels.flatMap((each) => (textOf(each.id) ? [[textOf(each.id), each]] : [])))

    const options = [
        { id: '', name: t('channels.default.none') },
        ...[...ids].map(([id, channel]) => ({ id, name: textOf(channel.name) || id })),
        ...(chosen && !ids.has(chosen)
            ? [{ id: chosen, name: t('channels.default.missing', { id: chosen }) }]
            : [])
    ]

    return (
        <>
            <div className="edits channels__default">
                <HelpBox topic="channel.default" name={t('channels.default.label')}>
                    <Labelled
                        label={t('channels.default.label')}
                        help={t('channels.default.help')}
                        found={found}
                    >
                        {(tied) => (
                            <select
                                {...tied}
                                className="input"
                                disabled={!canEdit}
                                value={chosen}
                                onChange={(event) =>
                                    edit(
                                        ['project', 'defaultChannel'],
                                        defaultWritten(event.target.value, published),
                                        'choice'
                                    )
                                }
                            >
                                {options.map((each) => (
                                    <option key={each.id} value={each.id}>
                                        {each.name}
                                    </option>
                                ))}
                            </select>
                        )}
                    </Labelled>
                </HelpBox>
            </div>
            {/* On a phone nothing is changed: what is chosen is said. */}
            <div className="phone-only">
                <p>
                    {t('channels.default.said', {
                        name: options.find((each) => each.id === chosen)?.name ?? chosen
                    })}
                </p>
                {found.length > 0 && <Problems found={found} />}
            </div>
        </>
    )
}

/** The name of a kind of chat, or what is written where it is none. */
function useKindName() {
    const { t } = useTranslation('build')

    return (kind: unknown) => {
        const known = NOTIFIER_KINDS.find((each) => each === kind)

        return known ? t(`channels.kind.${known}`) : asWritten(kind) || '—'
    }
}

function Row({
    builder,
    channel,
    known,
    children
}: {
    builder: Builder
    channel: Item
    known: ReturnType<typeof useSenders>
    /** What can be done with it, in a cell of its own. */
    children?: ReactNode
}) {
    const { t } = useTranslation('build')
    const kindName = useKindName()
    const { document: draft, issues } = builder
    const name = textOf(channel.name) || textOf(channel.id) || t('channels.unnamed')
    const found = issuesAt(issues, ['channels', { key: keyOf(channel) as string }])
    // Left out, it is English (03 §10.1).
    const locale = channel.locale ?? 'en'
    const zone = textOf(channel.timezone) || textOf(member(member(draft, 'project'), 'timezone')) || 'UTC'
    const language = locale === 'en' || locale === 'th' ? t(`channels.language.${locale}`) : asWritten(locale)
    // `null` is no target yet.
    const target = asWritten(channel.target ?? undefined)
    const fault = unshownTarget(channel)

    return (
        <tr>
            <th scope="row">
                <span className="ledger__free">
                    {name}
                    <span className="ledger__under">{kindName(channel.kind)}</span>
                    <span className="ledger__under">{t('channels.cards', { language, zone })}</span>
                </span>
                {found.length > 0 && <Problems found={found} />}
            </th>
            <td data-label={t('channels.column.target')}>
                <span className="ledger__free">
                    {fault ? (
                        // It may be a credential: what it says is not shown.
                        <>
                            {t(fault === 'url' ? 'channels.target.aUrl' : 'channels.target.unshown')}
                            <span className="ledger__under">
                                {t(mendWord(fault, channel))} {t('channels.target.replace')}
                            </span>
                        </>
                    ) : !target ? (
                        t('channels.target.none')
                    ) : byWebhook(channel) ? (
                        <>
                            {t('channels.target.secret', { name: target })}
                            <span className="ledger__under">{t('channels.target.noButtons')}</span>
                        </>
                    ) : channel.kind === 'google_chat' ? (
                        t('channels.target.space', { space: target })
                    ) : (
                        target
                    )}
                </span>
            </td>
            <td data-label={t('channels.column.connection')}>
                <Through channel={channel} known={known} />
            </td>
            <td data-label={t('channels.column.hears')}>
                <Hears document={draft} id={channel.id} />
            </td>
            {children}
        </tr>
    )
}

const REACH_WORDS = {
    unsent: 'channels.reach.unsent',
    none: 'channels.reach.none',
    gone: 'channels.reach.gone',
    off: 'channels.reach.off',
    not_allowed: 'channels.reach.not_allowed',
    other: 'channels.reach.other',
    failing: 'channels.reach.failing',
    unchecked: 'channels.reach.unchecked'
} as const satisfies Record<Exclude<Reach, 'ok'>, string>

function Through({ channel, known }: { channel: Item; known: ReturnType<typeof useSenders> }) {
    const { t } = useTranslation('build')
    const kindName = useKindName()
    const { connections, senders, error } = known
    if (!connections || !senders) {
        return <span className="soft">{t(error ? 'channels.unchecked' : 'channels.loading')}</span>
    }
    const row = connectionOf(channel, connections)
    const reach = reachOf(channel, connections, senders)

    return (
        <span className="ledger__free">
            {row ? row.name : t(asWritten(channel.connection) ? 'channels.gone' : 'channels.noConnection')}
            {reach !== 'ok' && (
                <span className={reach === 'unchecked' ? 'ledger__under' : 'fault fault--care'}>
                    {reach !== 'unchecked' && (reach === 'failing' ? <WarnIcon /> : <ErrorIcon />)}
                    <span>{t(REACH_WORDS[reach], { kind: kindName(channel.kind) })}</span>
                </span>
            )}
        </span>
    )
}

function Hears({ document, id }: { document: unknown; id: unknown }) {
    const { t } = useTranslation('build')
    const { isDefault, routes, actions, cards } = hearsOf(document, id)
    const names = (items: Item[], field: 'name' | 'label', unnamed: string) =>
        joinNames(
            items.map((each) => textOf(each[field]) || textOf(each.id) || unnamed),
            t
        )
    const said = [
        isDefault && t('channels.hears.default'),
        routes.length > 0 &&
            t('channels.hears.routes', {
                count: routes.length,
                names: joinNames(
                    routes.map((each) => routeName(document, each, t)),
                    t
                )
            }),
        actions.length > 0 &&
            t('channels.hears.actions', {
                count: actions.length,
                names: names(actions, 'label', t('actions.unnamed'))
            }),
        cards > 0 && t('channels.hears.cards', { count: cards })
    ].filter((each): each is string => !!each)

    // A card template says what a card looks like there, and sends nothing by itself.
    const silent = !isDefault && routes.length === 0 && actions.length === 0

    return (
        <ul className="ledger__free">
            {silent && <li className="soft">{t('channels.hears.nothing')}</li>}
            {said.map((each) => (
                <li key={each}>{each}</li>
            ))}
        </ul>
    )
}
