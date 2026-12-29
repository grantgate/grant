// SPDX-License-Identifier: Apache-2.0
// The chats a project's cards go to (04 §13.1): where each one posts, through which connection, whether
// anything can reach it, and what sends there.

import { NOTIFIER_KINDS } from '@grantgate/config-model'
import { ErrorIcon, WarnIcon } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { joinNames } from '../builder-words.ts'
import { byWebhook, channelItems, connectionOf, hearsOf, type Reach, reachOf } from '../channel-facts.ts'
import { isItemList, keyOf, member } from '../draft-document.ts'
import { issuesAt } from '../draft-issues.ts'
import { asWritten, type Item, textOf } from '../environment-facts.ts'
import { ErrorNote } from '../ui.tsx'
import { type Builder, useBuilder } from './configure.tsx'
import { Problems } from './problems.tsx'

/** The organization's connections, and which kinds of them this server posts cards with. */
function useSenders({ client, organization }: Builder) {
    const connections = useQuery({
        queryKey: ['connections', organization],
        queryFn: () => client.connections()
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
    const { document: draft, issues } = builder
    const known = useSenders(builder)
    const written = member(draft, 'channels')
    const unreadable = written !== undefined && !isItemList(written)
    const items = channelItems(draft)
    // Of the list as a whole, and of the default: said where no channel's row says it.
    const whole = [
        ...issuesAt(issues, ['channels']).filter((issue) => issue.at.length === 1),
        ...issuesAt(issues, ['project', 'defaultChannel'])
    ]

    return (
        <div className="space-y-4">
            <h1 className="title">{t('channels.title')}</h1>
            <p className="lede">{t('channels.lede')}</p>
            {whole.length > 0 && <Problems found={whole} />}
            {known.error && (
                <ErrorNote error={known.error}>
                    <button type="button" className="underline" onClick={known.again}>
                        {t('channels.tryAgain')}
                    </button>
                </ErrorNote>
            )}
            {unreadable ? (
                <p className="soft">{t('channels.unreadable')}</p>
            ) : items.length === 0 ? (
                <div className="empty">
                    <h2 className="h">{t('channels.none')}</h2>
                    <p>{t('channels.noneBody')}</p>
                </div>
            ) : (
                <table className="ledger">
                    <caption className="sr-only">{t('channels.title')}</caption>
                    <thead>
                        <tr>
                            <th scope="col">{t('channels.column.channel')}</th>
                            <th scope="col">{t('channels.column.target')}</th>
                            <th scope="col">{t('channels.column.connection')}</th>
                            <th scope="col">{t('channels.column.hears')}</th>
                        </tr>
                    </thead>
                    <tbody>
                        {items.map((channel) => (
                            <Row key={keyOf(channel)} builder={builder} channel={channel} known={known} />
                        ))}
                    </tbody>
                </table>
            )}
        </div>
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
    known
}: {
    builder: Builder
    channel: Item
    known: ReturnType<typeof useSenders>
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
    const target = asWritten(channel.target)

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
                    {!target ? (
                        t('channels.target.none')
                    ) : target.includes('://') ? (
                        // A URL may hold its own key: what it says is not shown.
                        <>
                            {t('channels.target.aUrl')}
                            <span className="ledger__under">{t('channels.target.url')}</span>
                        </>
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
        </tr>
    )
}

const REACH_WORDS = {
    unsent: 'channels.reach.unsent',
    none: 'channels.reach.none',
    gone: 'channels.reach.gone',
    off: 'channels.reach.off',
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
                names: names(routes, 'name', t('channels.hears.unnamedRoute'))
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
