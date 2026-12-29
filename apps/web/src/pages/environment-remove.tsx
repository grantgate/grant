// SPDX-License-Identifier: Apache-2.0
// Removing an environment (04 §7.3). What something still names is not removed: what names it is listed
// instead, to be taken out there first.

import { Button } from '@grantgate/ui'
import { Link } from '@tanstack/react-router'
import { Trans, useTranslation } from 'react-i18next'
import { joinAnd } from '../builder-words.ts'
import { Dialog } from '../dialog.tsx'
import { keyOf } from '../draft-document.ts'
import {
    type EnvironmentUse,
    environmentItems,
    environmentsUnread,
    environmentUses,
    type Item,
    textOf,
    type UnreadKind
} from '../environment-facts.ts'
import { ruleName } from '../rule-words.ts'
import type { Builder } from './configure.tsx'

const UNREAD = {
    actions: 'environments.remove.actions',
    rules: 'environments.remove.rules',
    cards: 'environments.remove.cards',
    routes: 'environments.remove.routes'
} as const satisfies Record<UnreadKind, string>

export function RemoveEnvironment({
    builder,
    environment,
    name,
    onRemove,
    onClose
}: {
    builder: Builder
    environment: Item
    name: string
    onRemove: () => void
    onClose: () => void
}) {
    const { t } = useTranslation('build')
    const items = environmentItems(builder.document)
    // A merge may leave two of one id: what names it keeps naming the one that stays.
    const twin = items.some((each) => keyOf(each) !== keyOf(environment) && each.id === environment.id)
    const id = typeof environment.id === 'string' ? environment.id : ''
    const uses = twin || !id ? [] : environmentUses(builder.document, id)
    const unread = twin || !id ? [] : environmentsUnread(builder.document)

    if (uses.length || unread.length) {
        return (
            <Dialog
                title={t(uses.length ? 'environments.remove.used' : 'environments.remove.mayBeUsed', {
                    name
                })}
                onClose={onClose}
                actions={
                    <Button variant="main" onClick={onClose}>
                        {t('environments.remove.close')}
                    </Button>
                }
            >
                <ul className="uses">
                    {uses.map((use, at) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: two rules may have one name, and the list is only read
                        <li key={at}>
                            <Use builder={builder} use={use} />
                        </li>
                    ))}
                </ul>
                {unread.length > 0 && (
                    <p>
                        <Trans
                            i18nKey="environments.remove.unread"
                            ns="build"
                            values={{
                                names: (
                                    <>
                                        {joinAnd(
                                            unread.map((kind) => t(UNREAD[kind])),
                                            t
                                        )}
                                    </>
                                )
                            }}
                        />
                    </p>
                )}
                <p>{t(uses.length ? 'environments.remove.first' : 'environments.remove.firstUnread')}</p>
            </Dialog>
        )
    }

    return (
        <Dialog
            title={t('environments.remove.question', { name })}
            onClose={onClose}
            actions={
                <>
                    <Button onClick={onClose}>{t('environments.cancel')}</Button>
                    <Button variant="danger-main" disabled={!builder.canEdit} onClick={onRemove}>
                        {t('environments.remove.confirm')}
                    </Button>
                </>
            }
        >
            <p>{t('environments.remove.body')}</p>
            {items.length === 1 && <p>{t('environments.remove.last')}</p>}
        </Dialog>
    )
}

/** One thing that names it, with the way there where it has a page. */
function Use({ builder, use }: { builder: Builder; use: EnvironmentUse }) {
    const { t } = useTranslation('build')
    const { project } = builder

    if (use.kind === 'card') {
        return t('environments.remove.card', { event: use.event ?? t('environments.remove.anyEvent') })
    }
    if (use.kind === 'route') {
        const name = textOf(use.item.name) || textOf(use.item.id) || t('actions.unnamed')

        return <Trans i18nKey="environments.remove.route" ns="build" values={{ name: <b>{name}</b> }} />
    }
    if (use.kind === 'rule') {
        const name = ruleName(use.item, t)
        const rule =
            typeof use.item.id === 'string' && use.item.id !== '' ? (
                <Link
                    to="/projects/$project/configure/rules/$rule"
                    params={{ project, rule: use.item.id }}
                    className="underline"
                >
                    {name}
                </Link>
            ) : (
                <b>{name}</b>
            )

        return <Trans i18nKey="environments.remove.rule" ns="build" values={{ name: rule }} />
    }
    const { action } = use
    const name = textOf(action.label) || textOf(action.id) || t('actions.unnamed')
    const link =
        typeof action.id === 'string' && action.id !== '' ? (
            <Link
                to="/projects/$project/configure/actions/$action"
                params={{ project, action: action.id }}
                className="underline"
            >
                {name}
            </Link>
        ) : (
            <b>{name}</b>
        )

    return <Trans i18nKey={`environments.remove.${use.kind}`} ns="build" values={{ name: link }} />
}
