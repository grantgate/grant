// SPDX-License-Identifier: Apache-2.0
// Which news goes where (04 §13.2): the routes in the order they are read, each as a sentence, and what
// becomes of an event that none of them takes.

import { LIMITS } from '@grantgate/config-model'
import { Button, ErrorIcon, PlusIcon } from '@grantgate/ui'
import { type ReactNode, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { freeId, moved, strings } from '../action-facts.ts'
import { joinNames } from '../builder-words.ts'
import { channelItems, routeName } from '../channel-facts.ts'
import { Dialog } from '../dialog.tsx'
import { isItemList, keyOf, member } from '../draft-document.ts'
import { issuesAt } from '../draft-issues.ts'
import type { DraftWord } from '../draft-saver.ts'
import { type Item, textOf } from '../environment-facts.ts'
import { HelpButton } from '../help-button.tsx'
import { routeItems, routeWhen } from '../route-words.ts'
import type { Builder } from './configure.tsx'
import { OrderButtons, useOrder } from './order-buttons.tsx'
import { Problems } from './problems.tsx'
import { RouteEditor } from './route-editor.tsx'

export function ChannelRoutes({ builder, otherwise }: { builder: Builder; otherwise: ReactNode }) {
    const { t } = useTranslation('build')
    const { document: draft, canEdit, edit, issues } = builder
    const written = member(draft, 'routing')
    const unreadable = written !== undefined && !isItemList(written)
    const routes = routeItems(draft)
    const [refused, setRefused] = useState<DraftWord>()
    const [removing, setRemoving] = useState<string | null>(null)
    // By its key; the one just added by where it went, until it has one.
    const [open, setOpen] = useState<string | { added: number }>()
    // While rows of the open one are not finished, another is not opened over them.
    const [holding, setHolding] = useState(false)
    const list = useRef<HTMLOListElement>(null)
    const heading = useRef<HTMLHeadingElement>(null)
    const order = useOrder(list)
    const called = (route: Item) => routeName(draft, route, t)
    const whole = issuesAt(issues, ['routing']).filter((issue) => issue.at.length === 1)
    const doomed = routes.find((each) => keyOf(each) === removing)
    const added = typeof open === 'object' ? keyOf(routes[open.added]) : undefined
    if (added) setOpen(added)
    const add = () => {
        const id = freeId('route', '', new Set(routes.map((each) => each.id)))
        const why = edit(['routing'], [...routes, { id, when: '', channels: [] }], 'choice')
        setRefused(why)
        if (!why) setOpen({ added: routes.length })
    }

    const move = (key: string, way: -1 | 1) => {
        const next = moved(routes, key, way)
        if (!next) return
        const at = routes.findIndex((each) => keyOf(each) === key)
        const why = edit(['routing'], next, 'choice')
        setRefused(why)
        if (!why) order.moved(key, way, called(routes[at] as Item), at + way + 1)
    }
    const remove = (key: string) => {
        const at = routes.findIndex((each) => keyOf(each) === key)
        // The remove button that is in its place then, or in the last one's; the heading where none is left.
        order.focusNext(() => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-remove]') ?? [])]
            return left[Math.min(at, left.length - 1)] ?? heading.current
        })
        setRefused(edit(['routing', { key }], undefined, 'choice'))
    }

    return (
        <section className="space-y-4" aria-labelledby="routes-heading" data-help="routing">
            <div className="helphead">
                <h2 className="h h--l" id="routes-heading" ref={heading} tabIndex={-1}>
                    {t('routes.title')}
                </h2>
                <HelpButton topic="routing" name={t('routes.title')} />
            </div>
            <p className="soft">{t('routes.how')}</p>
            {refused && (
                <p role="alert" className="fault">
                    <ErrorIcon />
                    <span>{t(refused)}</span>
                </p>
            )}
            {whole.length > 0 && <Problems found={whole} />}
            {unreadable ? (
                <p className="soft">{t('routes.unreadable')}</p>
            ) : (
                <>
                    {routes.length === 0 && <p>{t('routes.none')}</p>}
                    <ol className="routes" ref={list}>
                        {routes.map((route, at) => (
                            <li key={keyOf(route)} data-key={keyOf(route)} className="routes__row">
                                <span className="routes__number" aria-hidden="true">
                                    {at + 1}
                                </span>
                                <div className="routes__says">
                                    <Sentence document={draft} route={route} />
                                    <Problems
                                        found={issuesAt(issues, ['routing', { key: keyOf(route) as string }])}
                                    />
                                </div>
                                {canEdit && (
                                    <span className="routes__do edits">
                                        <OrderButtons
                                            name={called(route)}
                                            first={at === 0}
                                            last={at === routes.length - 1}
                                            onMove={(way) => move(keyOf(route) as string, way)}
                                        />
                                        <Button
                                            variant="quiet"
                                            size="s"
                                            data-change
                                            disabled={holding}
                                            aria-expanded={open === keyOf(route)}
                                            aria-label={t('channels.changeNamed', { name: called(route) })}
                                            onClick={() =>
                                                setOpen(open === keyOf(route) ? undefined : keyOf(route))
                                            }
                                        >
                                            {t('channels.change')}
                                        </Button>
                                        <Button
                                            variant="quiet"
                                            size="s"
                                            data-remove
                                            aria-label={t('channels.removeNamed', { name: called(route) })}
                                            onClick={() => setRemoving(keyOf(route) as string)}
                                        >
                                            {t('channels.removeButton')}
                                        </Button>
                                    </span>
                                )}
                                {/* After its buttons: the tab order goes from them into what they opened. */}
                                {open === keyOf(route) && (
                                    <RouteEditor
                                        builder={builder}
                                        route={route}
                                        onHold={setHolding}
                                        onDone={() => {
                                            order.focusNext(() =>
                                                list.current
                                                    ?.querySelector(`[data-key="${keyOf(route)}"]`)
                                                    ?.querySelector<HTMLElement>('[data-change]')
                                            )
                                            setOpen(undefined)
                                        }}
                                    />
                                )}
                            </li>
                        ))}
                    </ol>
                    {canEdit && (
                        <Button
                            className="edits"
                            size="s"
                            disabled={holding || routes.length >= LIMITS.routing}
                            onClick={add}
                        >
                            <PlusIcon />
                            {t('routes.add')}
                        </Button>
                    )}
                </>
            )}
            {otherwise}
            {order.status}
            {doomed && (
                <Dialog
                    title={t('routes.remove.question', { name: called(doomed) })}
                    onClose={() => setRemoving(null)}
                    actions={
                        <>
                            <Button onClick={() => setRemoving(null)}>{t('channels.form.cancel')}</Button>
                            <Button
                                variant="danger-main"
                                disabled={!canEdit}
                                onClick={() => {
                                    setRemoving(null)
                                    remove(removing as string)
                                }}
                            >
                                {t('channels.remove.confirm')}
                            </Button>
                        </>
                    }
                >
                    <p>{t('routes.remove.body')}</p>
                </Dialog>
            )}
        </section>
    )
}

/** One route: when it takes an event, where it sends it, and whether it is the last one looked at. */
function Sentence({ document, route }: { document: unknown; route: Item }) {
    const { t } = useTranslation('build')
    const when = routeWhen(document, route.when, t)
    const channels = channelItems(document)
    const to = strings(route.channels).map((id) => {
        const channel = channels.find((each) => each.id === id)

        return channel ? textOf(channel.name) || id : t('channels.default.missing', { id })
    })

    return (
        <>
            <p className="routes__name">{routeName(document, route, t)}</p>
            <p>
                {when.kind === 'code' ? (
                    <Trans
                        i18nKey="routes.when.code"
                        ns="build"
                        values={{ code: <code>{when.code}</code> }}
                    />
                ) : when.kind === 'words' ? (
                    t('routes.when.words', { when: when.words })
                ) : (
                    t(`routes.when.${when.kind}`)
                )}
            </p>
            <p>{to.length ? t('routes.to', { channels: joinNames(to, t) }) : t('routes.nowhere')}</p>
            {route.stop === true && <p className="soft">{t('routes.stops')}</p>}
        </>
    )
}
