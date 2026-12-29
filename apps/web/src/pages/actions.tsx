// SPDX-License-Identifier: Apache-2.0
// The buttons of a project's releases, in the order people see them (04 §9): what each does in one line, how
// much of it is wrong, and the way to reorder, copy and delete them.

import { ActionsIcon, Button, ErrorIcon, PlusIcon, WarnIcon } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Fragment, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import {
    actionsOf,
    capital,
    changeOf,
    duplicated,
    type Executor,
    inShownOrder,
    moved,
    type NamersKind,
    namersUnread,
    type Referrer,
    referrers,
    summaryOf
} from '../action-facts.ts'
import { alsoText, askText, joinAnd, rowKeyOf } from '../builder-words.ts'
import { Dialog } from '../dialog.tsx'
import { isItemList, keyOf, member, type Path } from '../draft-document.ts'
import { issuesAt } from '../draft-issues.ts'
import type { DraftWord } from '../draft-saver.ts'
import { HelpButton } from '../help-button.tsx'
import { PlaceFlag } from '../place-flag.tsx'
import { ErrorNote } from '../ui.tsx'
import { NewAction } from './action-new.tsx'
import { type Builder, useBuilder } from './configure.tsx'
import { OrderButtons, useOrder } from './order-buttons.tsx'

type Action = ReturnType<typeof actionsOf>[number]

const nameOf = (action: Action, unnamed: string) => String(action.label || action.id || unnamed)
const FACES: Record<string, string> = { primary: 'btn btn--main', danger: 'btn btn--danger' }

/** The kinds of executor by name, for what a row says of each. */
export function useExecutors({ client, organization }: Builder) {
    const kinds = useQuery({ queryKey: ['executor-kinds', organization], queryFn: client.executorKinds })
    const each = [
        ...(kinds.data?.items.flatMap((kind) => kind.executors ?? []) ?? []),
        ...(kinds.data?.localExecutors ?? [])
    ]

    return { kinds, executors: new Map(each.map((executor) => [executor.kind, executor])) }
}

export function ProjectActions() {
    const { t } = useTranslation('build')
    const builder = useBuilder()
    const { project, document: draft, published, canEdit, edit } = builder
    const { kinds, executors } = useExecutors(builder)
    const actions = inShownOrder(actionsOf(draft))
    // Written as something else, on the JSON page: shown as no actions, a new one would take its place.
    const written = member(draft, 'actions')
    const unreadable = written !== undefined && !isItemList(written)
    const [removing, setRemoving] = useState<string | null>(null)
    const [adding, setAdding] = useState(false)
    const [refused, setRefused] = useState<DraftWord | undefined>()
    const list = useRef<HTMLOListElement>(null)
    const heading = useRef<HTMLHeadingElement>(null)
    const toolbar = useRef<HTMLDivElement>(null)
    const order = useOrder(list)
    const called = (action: Action) => nameOf(action, t('actions.unnamed'))

    /** Whether the draft took it. */
    const change = (path: Path, value: unknown) => {
        const no = edit(path, value, 'choice')
        setRefused(no)

        return !no
    }
    const move = (key: string, way: -1 | 1) => {
        const next = moved(actionsOf(draft), key, way)
        if (!next) return
        const at = actions.findIndex((action) => keyOf(action) === key)
        if (change(['actions'], next)) order.moved(key, way, called(actions[at] as Action), at + way + 1)
    }
    const remove = (key: string) => {
        const at = actions.findIndex((action) => keyOf(action) === key)
        // The delete button that is in its place then, or in the last one's; the heading where none is left.
        order.focusNext(() => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-delete]') ?? [])]
            return left[Math.min(at, left.length - 1)] ?? heading.current
        })
        change(['actions', { key }], undefined)
    }
    const duplicate = (key: string) => {
        const next = duplicated(actionsOf(draft), key, actionsOf(published))
        if (next) change(['actions'], next)
    }
    const doomed = actions.find((action) => keyOf(action) === removing)
    const add = canEdit && !unreadable && (
        <Button variant="main" className="edits" onClick={() => setAdding(true)}>
            <PlusIcon />
            {t('actions.new')}
        </Button>
    )

    return (
        <div className="space-y-4" data-help="actions">
            <div className="toolbar" ref={toolbar}>
                <div className="helphead">
                    <h1 className="title" ref={heading} tabIndex={-1}>
                        {t('actions.title')}
                    </h1>
                    <HelpButton topic="actions" name={t('actions.title')} />
                </div>
                {add}
            </div>
            <p className="lede">{t('actions.lede')}</p>
            {canEdit && (
                <p className="soft">
                    <Trans
                        i18nKey="actions.jsonNote"
                        ns="build"
                        values={{
                            link: (
                                <Link to="/projects/$project" params={{ project }} className="underline">
                                    {t('actions.jsonLink')}
                                </Link>
                            )
                        }}
                    />
                </p>
            )}
            {canEdit && <p className="soft phone-only">{t('actions.phoneOnly')}</p>}
            {refused && (
                <p role="alert" className="fault">
                    <ErrorIcon />
                    <span>{t(refused)}</span>
                </p>
            )}
            <ErrorNote error={kinds.error}>
                <button type="button" className="underline" onClick={() => void kinds.refetch()}>
                    {t('actions.tryAgain')}
                </button>
            </ErrorNote>
            {unreadable ? (
                <Unreadable />
            ) : actions.length === 0 ? (
                <div className="empty">
                    <span className="empty__line" aria-hidden="true">
                        <ActionsIcon />
                    </span>
                    <h2 className="h">{t('actions.emptyTitle')}</h2>
                    <p>{t('actions.emptyBody')}</p>
                    {add}
                </div>
            ) : (
                <ol className="actrows" ref={list}>
                    {actions.map((action, at) => {
                        const key = keyOf(action) as string

                        return (
                            <li key={key} data-key={key} className="actrow">
                                {canEdit && (
                                    <OrderButtons
                                        name={called(action)}
                                        first={at === 0}
                                        last={at === actions.length - 1}
                                        onMove={(way) => move(key, way)}
                                    />
                                )}
                                <What builder={builder} action={action} executors={executors} />
                                {canEdit && (
                                    <span className="actrow__do edits">
                                        <Button
                                            variant="quiet"
                                            size="s"
                                            aria-label={t('actions.duplicateLabel', { name: called(action) })}
                                            onClick={() => duplicate(key)}
                                        >
                                            {t('actions.duplicate')}
                                        </Button>
                                        <Button
                                            variant="quiet"
                                            size="s"
                                            data-delete
                                            aria-label={t('actions.deleteLabel', { name: called(action) })}
                                            onClick={() => setRemoving(key)}
                                        >
                                            {t('actions.delete')}
                                        </Button>
                                    </span>
                                )}
                            </li>
                        )
                    })}
                </ol>
            )}
            {order.status}
            {adding && !unreadable && (
                <NewAction
                    builder={builder}
                    onClose={() => setAdding(false)}
                    onMade={() => {
                        setAdding(false)
                        // The button in the empty list, which may have opened this, is gone by now.
                        order.focusNext(() => toolbar.current?.querySelector('button'))
                    }}
                />
            )}
            {doomed && (
                <Remove
                    builder={builder}
                    action={doomed}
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

/** Said where the draft holds something else than a list of actions, as the JSON page may leave it. */
export const Unreadable = () => {
    const { t } = useTranslation('build')

    return (
        <p role="alert" className="fault">
            <ErrorIcon />
            <span>{t('actions.unreadable')}</span>
        </p>
    )
}

/** Its face as people see it, what differs or is wrong, and in a line what it does. */
function What({
    builder,
    action,
    executors
}: {
    builder: Builder
    action: Action
    executors: ReadonlyMap<string, Executor>
}) {
    const { t } = useTranslation('build')
    const found = issuesAt(builder.issues, ['actions', { key: keyOf(action) as string }])
    const twin = actionsOf(builder.document).filter((each) => each.id === action.id).length > 1
    const errors = found.filter((issue) => issue.severity === 'error').length
    const warnings = found.length - errors
    const change = changeOf(action, builder.published)
    const { places, missing, runs, beforeAsks, alsoKeys } = summaryOf(action, builder.document, executors)
    const asks = askText(beforeAsks, t)
    const others = alsoText(alsoKeys, t)
    const runsName = runs.kind ? runs.name : t('actions.nothingYet')
    const rowKey = rowKeyOf({
        places: places.length > 0,
        unknown: missing.length > 0,
        asks: asks !== '',
        others: others !== ''
    })
    const more = rowKey === 'rowOnAfterMore' || rowKey === 'rowNoPlaceAfterMore'

    return (
        <div className="actrow__what">
            <div className="actrow__name">
                <h2>
                    <Name project={builder.project} action={action} twin={twin} />
                </h2>
                {change && (
                    <span className="chip chip--off">
                        {change === 'new' ? t('actions.newChip') : t('actions.changedChip')}
                    </span>
                )}
                {errors > 0 && (
                    <span className="fault">
                        <ErrorIcon />
                        <span>{t('actions.toFix', { count: errors })}</span>
                    </span>
                )}
                {warnings > 0 && (
                    <span className="actrow__care">
                        <WarnIcon />
                        {t('draft.warning', { count: warnings })}
                    </span>
                )}
            </div>
            <p className="actrow__says">
                <Trans
                    i18nKey={`actions.${rowKey}`}
                    ns="build"
                    values={{
                        places: (
                            <>
                                {places.map((place, at) => (
                                    <Fragment key={place.id}>
                                        <PlaceFlag
                                            name={place.name}
                                            color={place.color}
                                            protected={place.protected}
                                        />
                                        {(at < places.length - 1 || missing.length > 0) && ' '}
                                    </Fragment>
                                ))}
                                {missing.map((id, at) => (
                                    <Fragment key={id}>
                                        <span className="chip chip--off">{t('actions.missing', { id })}</span>
                                        {at < missing.length - 1 && ' '}
                                    </Fragment>
                                ))}
                            </>
                        ),
                        runs: (
                            <>
                                {runsName}
                                {runs.value !== undefined && (
                                    <>
                                        {' '}
                                        <code>{runs.value}</code>
                                    </>
                                )}
                            </>
                        ),
                        // As elements: text would be read as markup, and an environment may be named with it.
                        asks: <>{asks}</>,
                        others: <>{more ? capital(others) : others}</>
                    }}
                />
            </p>
        </div>
    )
}

/** The face of its button, which leads to its page; one without an id has no address yet. */
function Name({ project, action, twin }: { project: string; action: Action; twin: boolean }) {
    const { t } = useTranslation('build')
    const face = `${member(FACES, String(action.style)) ?? 'btn'} actrow__face`
    const called = nameOf(action, t('actions.unnamed'))
    if (typeof action.id !== 'string' || !action.id) return <span className={face}>{called}</span>

    return (
        <Link
            to="/projects/$project/configure/actions/$action"
            params={{ project, action: action.id }}
            // Two of one id, as a merge may leave: the key says which was pressed.
            search={twin ? { at: keyOf(action) } : {}}
            className={face}
        >
            {called}
        </Link>
    )
}

const NAME_OF_UNREAD = {
    rules: 'action.unreadRules',
    cards: 'action.unreadCards',
    routes: 'action.unreadRoutes'
} as const satisfies Record<NamersKind, string>

const unreadNames = (kinds: readonly NamersKind[], t: ReturnType<typeof useTranslation<'build'>>['t']) =>
    capital(
        joinAnd(
            kinds.map((each) => t(NAME_OF_UNREAD[each])),
            t
        )
    )

/** One of what names an action, in a whole sentence. */
function ReferrerName({ referrer }: { referrer: Referrer }) {
    const { t } = useTranslation('build')
    const name = <b>{referrer.name || t('action.unnamed')}</b>

    if (referrer.kind === 'rule') {
        return <Trans i18nKey="action.namesRule" ns="build" values={{ name }} />
    }
    if (referrer.kind === 'route') {
        return <Trans i18nKey="action.namesRoute" ns="build" values={{ name }} />
    }
    const channel = referrer.channel ? (
        <Trans i18nKey="action.cardChannel" ns="build" values={{ channel: <>{referrer.channel}</> }} />
    ) : (
        ''
    )
    const types = referrer.types?.length ? (
        <Trans i18nKey="action.cardTypes" ns="build" values={{ types: <>{joinAnd(referrer.types, t)}</> }} />
    ) : (
        ''
    )

    return (
        <Trans
            i18nKey="action.namesCard"
            ns="build"
            values={{
                event: <>{referrer.event ?? t('action.cardFallback')}</>,
                channel,
                types
            }}
        />
    )
}

/** Nothing that something else names is deleted: what names it is said instead (D-04.7). */
function Remove({
    builder,
    action,
    onRemove,
    onClose
}: {
    builder: Builder
    action: Action
    onRemove: () => void
    onClose: () => void
}) {
    const { t } = useTranslation('build')
    const called = (each: Action) => nameOf(each, t('actions.unnamed'))
    // A merge may leave two of one id: what names it keeps naming the one that stays.
    const twin = actionsOf(builder.document).some(
        (each) => each.id === action.id && keyOf(each) !== keyOf(action)
    )
    const named = twin ? [] : referrers(builder.document, String(action.id))
    // Nothing can name one without an id.
    const unread = twin || !action.id ? [] : namersUnread(builder.document)
    const notifies = Array.isArray(action.notify) && action.notify.length > 0

    if (named.length || unread.length) {
        return (
            <Dialog
                title={t(named.length ? 'actions.stillNamesTitle' : 'actions.mayNameTitle')}
                onClose={onClose}
                actions={
                    <Button variant="main" onClick={onClose}>
                        {t('actions.close')}
                    </Button>
                }
            >
                <ul>
                    {named.map((each, at) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: two rules may have one name, and the list only is read
                        <li key={at}>
                            <ReferrerName referrer={each} />
                        </li>
                    ))}
                </ul>
                <p>
                    {unread.length > 0 && (
                        <>
                            <Trans
                                i18nKey="action.unreadName"
                                ns="build"
                                values={{ names: <>{unreadNames(unread, t)}</> }}
                            />{' '}
                        </>
                    )}
                    {named.length
                        ? t(named.length === 1 ? 'actions.namedNothing' : 'actions.namedNothingMany')
                        : t('actions.unreadNothing')}{' '}
                    <Link to="/projects/$project" params={{ project: builder.project }} className="underline">
                        {t('actions.openJson')}
                    </Link>
                </p>
            </Dialog>
        )
    }

    return (
        <Dialog
            title={t('actions.deleteTitle', { name: called(action) })}
            onClose={onClose}
            actions={
                <>
                    <Button onClick={onClose}>{t('actions.cancel')}</Button>
                    <Button variant="danger-main" disabled={!builder.canEdit} onClick={onRemove}>
                        {t('actions.delete')}
                    </Button>
                </>
            }
        >
            <p>{t('actions.deleteBody')}</p>
            {twin && <p>{t('actions.deleteTwin')}</p>}
            {notifies && <p>{t('actions.deleteNotify')}</p>}
        </Dialog>
    )
}
