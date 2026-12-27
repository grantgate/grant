// SPDX-License-Identifier: Apache-2.0
// The buttons of a project's releases, in the order people see them (04 §9): what each does in one line, how
// much of it is wrong, and the way to reorder, copy and delete them.

import {
    ActionsIcon,
    Button,
    DownIcon,
    ErrorIcon,
    PlaceFlag,
    PlusIcon,
    UpIcon,
    WarnIcon
} from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Fragment, useEffect, useRef, useState } from 'react'
import {
    actionsOf,
    afterSaid,
    capital,
    changeOf,
    duplicated,
    type Executor,
    inShownOrder,
    moved,
    referrers,
    summaryOf
} from '../action-facts.ts'
import { Dialog } from '../dialog.tsx'
import { isItemList, keyOf, member, type Path } from '../draft-document.ts'
import { issuesAt } from '../draft-issues.ts'
import { ErrorNote } from '../ui.tsx'
import { NewAction } from './action-new.tsx'
import { type Builder, useBuilder } from './configure.tsx'

type Action = ReturnType<typeof actionsOf>[number]

const nameOf = (action: Action) => String(action.label || action.id || 'Without a name')
const FACES: Record<string, string> = { primary: 'btn btn--main', danger: 'btn btn--danger' }

/** The kinds of executor by name, for what a row says of each. */
export function useExecutors({ client, organization }: Builder) {
    const kinds = useQuery({ queryKey: ['executor-kinds', organization], queryFn: client.executorKinds })
    const each = [
        ...(kinds.data?.items.flatMap((kind) => kind.executors ?? []) ?? []),
        ...(kinds.data?.localExecutors ?? [])
    ]

    return { kinds, executors: new Map<string, Executor>(each.map((executor) => [executor.kind, executor])) }
}

export function ProjectActions() {
    const builder = useBuilder()
    const { project, document: draft, published, canEdit, edit } = builder
    const { kinds, executors } = useExecutors(builder)
    const actions = inShownOrder(actionsOf(draft))
    // Written as something else, on the JSON page: shown as no actions, a new one would take its place.
    const written = member(draft, 'actions')
    const unreadable = written !== undefined && !isItemList(written)
    const [removing, setRemoving] = useState<string | null>(null)
    const [adding, setAdding] = useState(false)
    const [refused, setRefused] = useState<string | undefined>()
    const list = useRef<HTMLOListElement>(null)
    const heading = useRef<HTMLHeadingElement>(null)
    const toolbar = useRef<HTMLDivElement>(null)
    // Where the keyboard goes once the list is drawn again, what it was on having moved or gone.
    const focus = useRef<(() => HTMLElement | null | undefined) | null>(null)

    useEffect(() => {
        const wanted = focus.current
        focus.current = null
        wanted?.()?.focus()
    })

    const change = (path: Path, value: unknown) => setRefused(edit(path, value, 'choice'))
    const move = (key: string, way: -1 | 1) => {
        const next = moved(actionsOf(draft), key, way)
        if (!next) return
        focus.current = () => {
            const row = list.current?.querySelector(`[data-key="${key}"]`)
            const [up, down] = row?.querySelectorAll<HTMLButtonElement>('.orderbtns button') ?? []
            const [pressed, other] = way < 0 ? [up, down] : [down, up]
            // At an end the one pressed is off, and takes no focus.
            return pressed?.disabled ? other : pressed
        }
        change(['actions'], next)
    }
    const remove = (key: string) => {
        const at = actions.findIndex((action) => keyOf(action) === key)
        // The delete button that is in its place then, or in the last one's; the heading where none is left.
        focus.current = () => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-delete]') ?? [])]
            return left[Math.min(at, left.length - 1)] ?? heading.current
        }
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
            New action
        </Button>
    )

    return (
        <div className="space-y-4">
            <div className="toolbar" ref={toolbar}>
                <h1 className="title" ref={heading} tabIndex={-1}>
                    Actions
                </h1>
                {add}
            </div>
            <p className="lede">The buttons on a release, in the order people see them.</p>
            {canEdit && (
                <p className="soft">
                    Opening an action edits its basics and where it shows. The rest is changed{' '}
                    <Link to="/projects/$project" params={{ project }} className="underline">
                        in the JSON of the configuration
                    </Link>
                    .
                </p>
            )}
            {canEdit && (
                <p className="soft phone-only">To change the actions, open this on a wider screen.</p>
            )}
            {refused && (
                <p role="alert" className="fault">
                    <ErrorIcon />
                    <span>{refused}</span>
                </p>
            )}
            <ErrorNote error={kinds.error}>
                <button type="button" className="underline" onClick={() => void kinds.refetch()}>
                    Try again
                </button>
            </ErrorNote>
            {unreadable ? (
                <Unreadable />
            ) : actions.length === 0 ? (
                <div className="empty">
                    <span className="empty__line" aria-hidden="true">
                        <ActionsIcon />
                    </span>
                    <h2 className="h">No buttons yet</h2>
                    <p>
                        An action runs a workflow you already have, calls a service, or walks people through a
                        checklist.
                    </p>
                    {add}
                </div>
            ) : (
                <ol className="actrows" ref={list}>
                    {actions.map((action, at) => {
                        const key = keyOf(action) as string

                        return (
                            <li key={key} data-key={key} className="actrow">
                                {canEdit && (
                                    <span className="orderbtns edits">
                                        <button
                                            type="button"
                                            className="iconbtn"
                                            aria-label={`Move ${nameOf(action)} up`}
                                            disabled={at === 0}
                                            onClick={() => move(key, -1)}
                                        >
                                            <UpIcon />
                                        </button>
                                        <button
                                            type="button"
                                            className="iconbtn"
                                            aria-label={`Move ${nameOf(action)} down`}
                                            disabled={at === actions.length - 1}
                                            onClick={() => move(key, 1)}
                                        >
                                            <DownIcon />
                                        </button>
                                    </span>
                                )}
                                <What builder={builder} action={action} executors={executors} />
                                {canEdit && (
                                    <span className="actrow__do edits">
                                        <Button
                                            variant="quiet"
                                            size="s"
                                            aria-label={`Duplicate ${nameOf(action)}`}
                                            onClick={() => duplicate(key)}
                                        >
                                            Duplicate
                                        </Button>
                                        <Button
                                            variant="quiet"
                                            size="s"
                                            data-delete
                                            aria-label={`Delete ${nameOf(action)}`}
                                            onClick={() => setRemoving(key)}
                                        >
                                            Delete
                                        </Button>
                                    </span>
                                )}
                            </li>
                        )
                    })}
                </ol>
            )}
            {adding && !unreadable && (
                <NewAction
                    builder={builder}
                    onClose={() => setAdding(false)}
                    onMade={() => {
                        setAdding(false)
                        // The button in the empty list, which may have opened this, is gone by now.
                        focus.current = () => toolbar.current?.querySelector('button')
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
export const Unreadable = () => (
    <p role="alert" className="fault">
        <ErrorIcon />
        <span>
            The actions in the draft are not a list the builder can show. Correct them in the JSON of the
            configuration.
        </span>
    </p>
)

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
    const found = issuesAt(builder.issues, ['actions', { key: keyOf(action) as string }])
    const twin = actionsOf(builder.document).filter((each) => each.id === action.id).length > 1
    const errors = found.filter((issue) => issue.severity === 'error').length
    const warnings = found.length - errors
    const change = changeOf(action, builder.published)
    const { places, missing, runs, before, also } = summaryOf(action, builder.document, executors)
    const others = also.join(' or ')

    return (
        <div className="actrow__what">
            <div className="actrow__name">
                <h2>
                    <Name project={builder.project} action={action} twin={twin} />
                </h2>
                {change && <span className="chip chip--off">{change === 'new' ? 'New' : 'Changed'}</span>}
                {errors > 0 && (
                    <span className="fault">
                        <ErrorIcon />
                        <span>{errors} to fix</span>
                    </span>
                )}
                {warnings > 0 && (
                    <span className="actrow__care">
                        <WarnIcon />
                        {warnings} {warnings === 1 ? 'warning' : 'warnings'}
                    </span>
                )}
            </div>
            <p className="actrow__says">
                {places.length || missing.length ? 'On ' : 'Without an environment, '}
                {places.map((place) => (
                    <Fragment key={place.id}>
                        <PlaceFlag name={place.name} color={place.color} protected={place.protected} />{' '}
                    </Fragment>
                ))}
                {missing.map((id) => (
                    <Fragment key={id}>
                        <span className="chip chip--off">missing: {id}</span>{' '}
                    </Fragment>
                ))}
                runs {runs.name}
                {runs.value !== undefined && (
                    <>
                        {' '}
                        <code>{runs.value}</code>
                    </>
                )}
                {
                    // Where no place chosen is there, what it would ask is not known.
                    !places.length && missing.length
                        ? '.'
                        : before.length
                          ? `, after ${afterSaid(before)}.${others && ` ${capital(others)} may ask for more.`}`
                          : `. Nobody has to confirm or approve${others && `, though ${others} may ask for it`}.`
                }
            </p>
        </div>
    )
}

/** The face of its button, which leads to its page; one without an id has no address yet. */
function Name({ project, action, twin }: { project: string; action: Action; twin: boolean }) {
    const face = `${member(FACES, String(action.style)) ?? 'btn'} actrow__face`
    if (typeof action.id !== 'string' || !action.id) return <span className={face}>{nameOf(action)}</span>

    return (
        <Link
            to="/projects/$project/configure/actions/$action"
            params={{ project, action: action.id }}
            // Two of one id, as a merge may leave: the key says which was pressed.
            search={twin ? { at: keyOf(action) } : {}}
            className={face}
        >
            {nameOf(action)}
        </Link>
    )
}

const NAMED = { rule: 'The rule', card: 'The card for', route: 'The notification route' }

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
    // A merge may leave two of one id: what names it keeps naming the one that stays.
    const twin = actionsOf(builder.document).some(
        (each) => each.id === action.id && keyOf(each) !== keyOf(action)
    )
    const named = twin ? [] : referrers(builder.document, String(action.id))
    const notifies = Array.isArray(action.notify) && action.notify.length > 0

    if (named.length) {
        return (
            <Dialog
                title="Something still names this action"
                onClose={onClose}
                actions={
                    <Button variant="main" onClick={onClose}>
                        Close
                    </Button>
                }
            >
                <ul>
                    {named.map((each, at) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: two rules may have one name, and the list only is read
                        <li key={at}>
                            {NAMED[each.kind]} <b>{each.name}</b>
                        </li>
                    ))}
                </ul>
                <p>
                    Change or delete {named.length === 1 ? 'that' : 'those'} first.{' '}
                    <Link to="/projects/$project" params={{ project: builder.project }} className="underline">
                        Open the configuration as JSON
                    </Link>
                </p>
            </Dialog>
        )
    }

    return (
        <Dialog
            title={`Delete “${nameOf(action)}”?`}
            onClose={onClose}
            actions={
                <>
                    <Button onClick={onClose}>Cancel</Button>
                    <Button variant="danger-main" disabled={!builder.canEdit} onClick={onRemove}>
                        Delete
                    </Button>
                </>
            }
        >
            <p>It goes from the draft, and from releases once that is published. Its runs stay in history.</p>
            {twin && <p>Another action has this id, so what names the id stays.</p>}
            {notifies && <p>Its own notifications go with it.</p>}
        </Dialog>
    )
}
