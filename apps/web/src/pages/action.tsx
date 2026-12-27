// SPDX-License-Identifier: Apache-2.0
// One action (04 §10): what it does as a sentence, and its sections, each with what it holds in a line. A
// part of the sentence, and the menu beside the sections, open the section it comes from.

import { ErrorIcon, PlaceFlag, WarnIcon } from '@grantgate/ui'
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { actionsOf, referrers } from '../action-facts.ts'
import { readActionSearch, SECTIONS, sectionLines, sectionOf } from '../action-sections.ts'
import { type Part, type SectionName, sentenceOf } from '../action-sentence.ts'
import { isItemList, keyOf, member } from '../draft-document.ts'
import { issuesAt, type Located } from '../draft-issues.ts'
import { ErrorNote } from '../ui.tsx'
import { Unreadable, useExecutors } from './actions.tsx'
import { useBuilder } from './configure.tsx'

const ROUTE = '/projects/$project/configure/actions/$action'

export function ProjectAction() {
    const { project, document: draft, canEdit } = useBuilder()
    const { action: id } = useParams({ from: ROUTE })
    const { at } = useSearch({ from: ROUTE })
    const written = member(draft, 'actions')

    // As the list page has it: nothing is said of one action among what cannot be read as actions.
    if (written !== undefined && !isItemList(written)) {
        return (
            <div className="space-y-4">
                <h1 className="title">Action</h1>
                <Unreadable />
            </div>
        )
    }

    const alike = actionsOf(draft).filter((each) => each.id === id)
    const pressed = alike.find((each) => keyOf(each) === at)
    const action = pressed ?? alike[0]

    if (!action) {
        return (
            <div className="space-y-4">
                <h1 className="title">No such action</h1>
                <p>This action is not in the {canEdit ? 'draft' : 'configuration'}.</p>
                <Link to="/projects/$project/configure/actions" params={{ project }} className="underline">
                    Back to the actions
                </Link>
            </div>
        )
    }

    // Its own for each action: nothing of one that was shown, such as what was open, goes on to the next.
    return <Page key={keyOf(action)} action={action} alike={alike.length} pressed={pressed !== undefined} />
}

/** One action's page. `alike`: how many have its id; `pressed`: whether the address names which. */
function Page({
    action,
    alike,
    pressed
}: {
    action: Record<string, unknown>
    alike: number
    pressed: boolean
}) {
    const builder = useBuilder()
    const { project, document: draft, published, canEdit, issues } = builder
    const search = useSearch({ from: ROUTE })
    const navigate = useNavigate({ from: ROUTE })
    const { kinds, executors } = useExecutors(builder)
    const [open, setOpen] = useState<ReadonlySet<SectionName>>(
        () => new Set(search.section ? [search.section] : [])
    )
    // The section to bring into view once it is drawn open.
    const going = useRef<SectionName | null>(search.section ?? null)
    // The section the address asked for last, to follow it as the history is moved through.
    const asked = useRef(search.section)

    useEffect(() => {
        const name = search.section
        if (name === asked.current) return
        asked.current = name
        if (!name) return
        going.current = name
        setOpen((was) => (was.has(name) ? was : new Set(was).add(name)))
    })
    useEffect(() => {
        if (going.current && bring(going.current)) going.current = null
    })

    const set = (name: SectionName, to: boolean) =>
        setOpen((was) => {
            if (was.has(name) === to) return was
            const next = new Set(was)
            if (to) next.add(name)
            else next.delete(name)
            return next
        })
    const show = (name: SectionName) => {
        // One that is open is gone to at once, as nothing is drawn anew for it.
        if (open.has(name)) bring(name)
        else going.current = name
        set(name, true)
        void navigate({
            search: (before) => ({ ...readActionSearch(before), section: name }),
            replace: true,
            // The section is where the page is to be, not its top.
            resetScroll: false
        })
    }

    const found = issuesAt(issues, ['actions', { key: keyOf(action) as string }])
    const lines = sectionLines(action, draft, executors)
    const parts = sentenceOf(action, draft, published, executors)
    const rules = referrers(draft, String(action.id)).filter((each) => each.kind === 'rule')

    return (
        <div className="space-y-4">
            <div className="toolbar">
                <h1 className="title">{String(action.label || action.id || 'Without a name')}</h1>
            </div>
            <ErrorNote error={kinds.error}>
                <button type="button" className="underline" onClick={() => void kinds.refetch()}>
                    Try again
                </button>
            </ErrorNote>
            {alike > 1 && (
                <p role="status" className="soft">
                    {alike} actions have this id.{' '}
                    {pressed
                        ? // The key in the address is counted anew on each load, and may name another after one.
                          'Check that this is the one you meant: the list opens each.'
                        : 'This is the first of them: open another from the list.'}
                </p>
            )}
            <Sentence parts={parts} at={search.at} onShow={show} />
            <ToFix found={found} onShow={show} />
            {parts.some((part) => typeof part !== 'string' && part.changed) && (
                <p className="soft">Dashed parts are in the draft and not live yet.</p>
            )}
            <div className="builder">
                <nav className="builder__menu" aria-label="Sections">
                    {SECTIONS.map(({ name, title }) => (
                        <button
                            key={name}
                            type="button"
                            aria-current={search.section === name ? 'true' : undefined}
                            onClick={() => show(name)}
                        >
                            {title}
                            <Count found={found.filter((issue) => sectionOf(issue) === name)} />
                        </button>
                    ))}
                </nav>
                <div>
                    {SECTIONS.map(({ name, title }) => (
                        <details
                            key={name}
                            id={`section-${name}`}
                            className="fold"
                            open={open.has(name)}
                            onToggle={(event) => set(name, event.currentTarget.open)}
                        >
                            <summary className="fold__head">
                                <h2 className="h">{title}</h2>
                                <span className="fold__line">{lines[name]}</span>
                            </summary>
                            <div className="fold__body">
                                {found
                                    .filter((issue) => sectionOf(issue) === name)
                                    .map((issue, at) => (
                                        <p
                                            // Two may be alike in all they say, as those of two headers are.
                                            // biome-ignore lint/suspicious/noArrayIndexKey: the list only is read
                                            key={`${issue.code} ${issue.path} ${at}`}
                                            className={issue.severity === 'error' ? 'fault' : 'care'}
                                        >
                                            {issue.severity === 'error' ? <ErrorIcon /> : <WarnIcon />}
                                            <span>{issue.message}</span>
                                        </p>
                                    ))}
                                {name === 'rules' && rules.length > 0 && (
                                    <ul>
                                        {rules.map((rule, at) => (
                                            // biome-ignore lint/suspicious/noArrayIndexKey: two rules may have one name, and the list only is read
                                            <li key={at}>{rule.name}</li>
                                        ))}
                                    </ul>
                                )}
                                {canEdit && (
                                    <p className="soft">
                                        For now this is changed in{' '}
                                        <Link
                                            to="/projects/$project"
                                            params={{ project }}
                                            className="underline"
                                        >
                                            the JSON of the configuration
                                        </Link>
                                        .
                                    </p>
                                )}
                            </div>
                        </details>
                    ))}
                </div>
            </div>
        </div>
    )
}

/** Scrolls a section to the top and takes the keyboard to its head, where it is in the page. */
function bring(name: SectionName) {
    const node = window.document.getElementById(`section-${name}`)
    node?.scrollIntoView({ block: 'start' })
    node?.querySelector('summary')?.focus({ preventScroll: true })
    return node !== null
}

/** The action said in one line; each part that is its own leads to where it is set. */
function Sentence({
    parts,
    at,
    onShow
}: {
    parts: readonly Part[]
    /** The key of the item pressed, which the address of a part keeps. */
    at: string | undefined
    onShow: (name: SectionName) => void
}) {
    return (
        <p className="sentence">
            {parts.map((part, place) =>
                typeof part === 'string' ? (
                    part
                ) : (
                    // A link, which wraps with the words as a button would not.
                    <a
                        // biome-ignore lint/suspicious/noArrayIndexKey: the parts have no other identity and hold no state
                        key={place}
                        href={`?${new URLSearchParams({ section: part.section, ...(at && { at }) })}`}
                        className={[
                            'sentence__part',
                            part.place && 'sentence__part--place',
                            part.changed && 'sentence__part--draft'
                        ]
                            .filter(Boolean)
                            .join(' ')}
                        onClick={(event) => {
                            // Asked for in another tab or window, it is the browser's to do.
                            if (event.metaKey || event.ctrlKey || event.shiftKey) return
                            event.preventDefault()
                            onShow(part.section)
                        }}
                    >
                        {part.place ? (
                            <PlaceFlag
                                name={part.place.name}
                                color={part.place.color}
                                protected={part.place.protected}
                            />
                        ) : (
                            part.text
                        )}
                        {part.changed && <span className="sr"> (not live yet)</span>}
                    </a>
                )
            )}
        </p>
    )
}

/** How much is wrong or doubtful under one heading. */
function Count({ found }: { found: readonly Located[] }) {
    const errors = found.filter((issue) => issue.severity === 'error').length
    const warnings = found.length - errors

    if (errors) {
        return (
            <span className="fault">
                <ErrorIcon />
                <span>{errors} to fix</span>
            </span>
        )
    }
    if (!warnings) return null

    return (
        <span className="care">
            <WarnIcon />
            {warnings} {warnings === 1 ? 'warning' : 'warnings'}
        </span>
    )
}

/** The first of what is wrong with the action, or else doubtful, and the way to it. */
function ToFix({ found, onShow }: { found: readonly Located[]; onShow: (name: SectionName) => void }) {
    const errors = found.filter((issue) => issue.severity === 'error')
    const first = errors[0] ?? found[0]
    if (!first) return null
    const many = errors.length
        ? `${errors.length} to fix`
        : `${found.length} ${found.length === 1 ? 'warning' : 'warnings'}`

    return (
        <p className={errors.length ? 'fault' : 'care'}>
            {errors.length ? <ErrorIcon /> : <WarnIcon />}
            <button type="button" className="underline" onClick={() => onShow(sectionOf(first))}>
                {many}: {first.message}
            </button>
        </p>
    )
}
