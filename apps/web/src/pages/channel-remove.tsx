// SPDX-License-Identifier: Apache-2.0
// Removing a channel (04 D-04.7). What something still names is not removed: what names it is listed
// instead, to be changed first.

import { Button } from '@grantgate/ui'
import { Link } from '@tanstack/react-router'
import { Trans, useTranslation } from 'react-i18next'
import { joinNames } from '../builder-words.ts'
import {
    type ChannelUse,
    channelItems,
    channelsUnread,
    channelUses,
    type UnreadKind
} from '../channel-facts.ts'
import { Dialog } from '../dialog.tsx'
import { keyOf } from '../draft-document.ts'
import { type Item, textOf } from '../environment-facts.ts'
import type { Builder } from './configure.tsx'

const UNREAD = {
    routes: 'channels.remove.routes',
    actions: 'channels.remove.actions',
    cards: 'channels.remove.cards'
} as const satisfies Record<UnreadKind, string>

export function RemoveChannel({
    builder,
    channel,
    name,
    onRemove,
    onClose
}: {
    builder: Builder
    channel: Item
    name: string
    onRemove: () => void
    onClose: () => void
}) {
    const { t } = useTranslation('build')
    // A merge may leave two of one id: what names it keeps naming the one that stays. And nothing can name
    // one without an id.
    const twin = channelItems(builder.document).some(
        (each) => keyOf(each) !== keyOf(channel) && each.id === channel.id
    )
    const named = !twin && textOf(channel.id) !== ''
    const uses = named ? channelUses(builder.document, channel.id) : []
    const unread = named ? channelsUnread(builder.document) : []

    if (uses.length || unread.length) {
        return (
            <Dialog
                title={t(uses.length ? 'channels.remove.used' : 'channels.remove.mayBeUsed', { name })}
                onClose={onClose}
                actions={
                    <Button variant="main" onClick={onClose}>
                        {t('channels.remove.close')}
                    </Button>
                }
            >
                <ul className="uses">
                    {uses.map((use, at) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: two routes may have one name, and the list is only read
                        <li key={at}>
                            <Use builder={builder} use={use} />
                        </li>
                    ))}
                </ul>
                {unread.length > 0 && (
                    <p>
                        {t('channels.remove.unread', {
                            names: joinNames(
                                unread.map((kind) => t(UNREAD[kind])),
                                t
                            )
                        })}
                    </p>
                )}
                <p>{t(uses.length ? 'channels.remove.first' : 'channels.remove.firstUnread')}</p>
            </Dialog>
        )
    }

    return (
        <Dialog
            title={t('channels.remove.question', { name })}
            onClose={onClose}
            actions={
                <>
                    <Button onClick={onClose}>{t('channels.form.cancel')}</Button>
                    <Button variant="danger-main" disabled={!builder.canEdit} onClick={onRemove}>
                        {t('channels.remove.confirm')}
                    </Button>
                </>
            }
        >
            <p>{t('channels.remove.body')}</p>
        </Dialog>
    )
}

/** One thing that names it, with the way there where it has a page. */
function Use({ builder, use }: { builder: Builder; use: ChannelUse }) {
    const { t } = useTranslation('build')

    if (use.kind === 'default') return t('channels.remove.default')
    if (use.kind === 'card') {
        return t('channels.remove.card', { event: use.event || t('channels.remove.anyEvent') })
    }
    const { item } = use
    if (use.kind === 'route') {
        const name = textOf(item.name) || textOf(item.id) || t('channels.unnamed')

        return <Trans i18nKey="channels.remove.route" ns="build" values={{ name: <b>{name}</b> }} />
    }
    const name = textOf(item.label) || textOf(item.id) || t('actions.unnamed')
    const link = textOf(item.id) ? (
        <Link
            to="/projects/$project/configure/actions/$action"
            params={{ project: builder.project, action: item.id as string }}
            search={{ section: 'notify' }}
            className="underline"
        >
            {name}
        </Link>
    ) : (
        <b>{name}</b>
    )

    return <Trans i18nKey="channels.remove.action" ns="build" values={{ name: link }} />
}
