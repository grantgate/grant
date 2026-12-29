// SPDX-License-Identifier: Apache-2.0
// The values that actions, rules and cards share (04 §14.1): each with its value, and what reads it. A
// variable is part of the draft, so anyone in the organization can read it: it is no place for a secret.

import { canonicalJson, LIMITS, VAR_NAME } from '@grantgate/config-model'
import { Button, ErrorIcon, Field, Note, PlusIcon } from '@grantgate/ui'
import { Link } from '@tanstack/react-router'
import { type FormEvent, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Dialog } from '../dialog.tsx'
import { isItemList, keyOf, member, type Path } from '../draft-document.ts'
import { issuesAt } from '../draft-issues.ts'
import type { DraftWord } from '../draft-saver.ts'
import { textOf } from '../environment-facts.ts'
import { type Missing, type Place, renamer, type Text, variableUses, whenMissing } from '../variable-facts.ts'
import { type Builder, useBuilder } from './configure.tsx'
import { useFocusNext } from './order-buttons.tsx'
import { Problems } from './problems.tsx'

type Item = Record<string, unknown>

const PLACES = {
    visible: 'variables.placeVisible',
    inputDefault: 'variables.placeInputDefault',
    inputVisible: 'variables.placeInputVisible',
    remote: 'variables.placeRemote',
    mapping: 'variables.placeMapping',
    settings: 'variables.placeSettings',
    result: 'variables.placeResult',
    when: 'variables.placeWhen',
    reason: 'variables.placeReason',
    route: 'variables.placeRoute',
    card: 'variables.placeCard',
    issueUrl: 'variables.placeIssueUrl'
} as const

/** What stands in the whole of a list that is not one. */
const LISTS = {
    action: 'variables.listActions',
    rule: 'variables.listRules',
    route: 'variables.listRoutes',
    card: 'variables.listCards',
    releaseType: 'variables.listReleaseTypes'
} as const

const PAGES = {
    action: '/projects/$project/configure/actions/$action',
    rule: '/projects/$project/configure/rules/$rule',
    releaseType: '/projects/$project/configure/release-types/$type'
} as const

/** Where a text stands, in words, with a way to what holds it where a page shows it. */
function Where({ project, place }: { project: string; place: Place }) {
    const { t } = useTranslation('build')
    const { owner, part } = place

    if (owner.whole) return t(LISTS[owner.kind])

    const words = t(PLACES[part], { name: owner.name || t('variables.unnamed') })
    const params = { project, action: owner.id, rule: owner.id, type: owner.id }

    return owner.id && owner.kind in PAGES ? (
        <Link to={PAGES[owner.kind as keyof typeof PAGES]} params={params} className="underline">
            {words}
        </Link>
    ) : (
        words
    )
}

function Places({ project, places }: { project: string; places: readonly Place[] }) {
    return (
        <ul className="varplaces">
            {places.map((place, at) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: two places may be called the same
                <li key={at}>
                    <Where project={project} place={place} />
                </li>
            ))}
        </ul>
    )
}

export function ProjectVariables() {
    const { t } = useTranslation('build')
    const builder = useBuilder()
    const { project, document: draft, canEdit, edit } = builder
    const written = member(draft, 'variables')
    // Written as something else, on the JSON page: not to be shown as no variables.
    const unreadable = written !== undefined && !isItemList(written)
    const variables = isItemList(written) ? written : []
    const uses = useMemo(() => variableUses(draft), [draft])
    const [adding, setAdding] = useState(false)
    const [removing, setRemoving] = useState<string | null>(null)
    const [naming, setNaming] = useState<string | null>(null)
    const [refused, setRefused] = useState<DraftWord>()
    const list = useRef<HTMLUListElement>(null)
    const heading = useRef<HTMLHeadingElement>(null)
    const focusNext = useFocusNext()
    const full = variables.length >= LIMITS.variables
    const doomed = variables.find((variable) => keyOf(variable) === removing)
    const moving = variables.find((variable) => keyOf(variable) === naming)
    const change = (path: Path, value: unknown, kind: 'typing' | 'choice' = 'choice') => {
        const no = edit(path, value, kind)
        setRefused(no)

        return !no
    }
    const remove = (key: string) => {
        const at = variables.findIndex((variable) => keyOf(variable) === key)
        // The button that is in its place then, or in the last one's; the heading where none is left.
        focusNext(() => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-remove]') ?? [])]
            return left[Math.min(at, left.length - 1)] ?? heading.current
        })
        // With none left the list is left out, as a document starts.
        change(variables.length === 1 ? ['variables'] : ['variables', { key }], undefined)
    }
    const add = canEdit && !unreadable && !full && (
        <Button variant="main" className="edits" onClick={() => setAdding(true)}>
            <PlusIcon />
            {t('variables.new')}
        </Button>
    )

    return (
        <div className="space-y-4">
            <div className="toolbar">
                <h1 className="title" ref={heading} tabIndex={-1}>
                    {t('variables.title')}
                </h1>
                {add}
            </div>
            <p className="lede">
                {t('variables.lede', { template: '{{ project.vars.NAME }}', condition: 'project.vars.NAME' })}
            </p>
            <p className="soft">{t('variables.notSecret')}</p>
            {canEdit && <p className="soft phone-only">{t('variables.phoneOnly')}</p>}
            {canEdit && full && (
                <p className="soft edits">{t('variables.max', { count: LIMITS.variables })}</p>
            )}
            {refused && (
                <p role="alert" className="fault">
                    <ErrorIcon />
                    <span>{t(refused)}</span>
                </p>
            )}
            <Problems
                found={issuesAt(builder.issues, ['variables']).filter((issue) => issue.at.length === 1)}
            />
            {uses.unread.length > 0 && (
                <Note tone="care" title={t('variables.unread')}>
                    <Places project={project} places={uses.unread} />
                </Note>
            )}
            {uses.unnamed.length > 0 && (
                <Note title={t('variables.anyOfThem')}>
                    <Places project={project} places={uses.unnamed} />
                </Note>
            )}
            {unreadable ? (
                <p role="alert" className="fault">
                    <ErrorIcon />
                    <span>{t('variables.unreadable')}</span>
                </p>
            ) : variables.length === 0 ? (
                <div className="empty">
                    <h2 className="h">{t('variables.emptyTitle')}</h2>
                    <p>{t('variables.emptyBody')}</p>
                    {add}
                </div>
            ) : (
                <ul className="varrows" ref={list}>
                    {variables.map((variable) => {
                        const key = keyOf(variable) as string

                        return (
                            <li key={key} data-key={key} className="varrow">
                                <Row
                                    builder={builder}
                                    variable={variable}
                                    texts={uses.named.get(textOf(variable.key)) ?? []}
                                    unsure={uses.unread.length > 0 || uses.unnamed.length > 0}
                                    onValue={(value) =>
                                        change(['variables', { key }, 'value'], value, 'typing')
                                    }
                                    onRename={() => setNaming(key)}
                                    onRemove={() => setRemoving(key)}
                                />
                            </li>
                        )
                    })}
                </ul>
            )}
            {adding && !unreadable && (
                <NewVariable
                    builder={builder}
                    variables={variables}
                    onClose={() => setAdding(false)}
                    onMade={(name) => {
                        setAdding(false)
                        focusNext(() => list.current?.querySelector<HTMLElement>(`[data-value="${name}"]`))
                    }}
                />
            )}
            {moving && (
                <Rename
                    builder={builder}
                    variable={moving}
                    variables={variables}
                    named={uses.named}
                    others={[...uses.unnamed, ...uses.unread]}
                    onClose={() => setNaming(null)}
                    onRenamed={() => {
                        setNaming(null)
                        focusNext(() =>
                            list.current?.querySelector<HTMLElement>(`[data-key="${naming}"] [data-rename]`)
                        )
                    }}
                />
            )}
            {doomed && (
                <Remove
                    builder={builder}
                    variable={doomed}
                    variables={variables}
                    texts={uses.named.get(textOf(doomed.key)) ?? []}
                    others={[...uses.unnamed, ...uses.unread]}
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

/** Its name, its value, what reads it, and what is wrong with it. */
function Row({
    builder,
    variable,
    texts,
    unsure,
    onValue,
    onRename,
    onRemove
}: {
    builder: Builder
    variable: Item
    texts: readonly Text[]
    /** Something may read it without being seen to. */
    unsure: boolean
    onValue: (value: string) => void
    onRename: () => void
    onRemove: () => void
}) {
    const { t } = useTranslation('build')
    const { project, canEdit, published } = builder
    const [open, setOpen] = useState(false)
    const reads = useId()
    const found = issuesAt(builder.issues, ['variables', { key: keyOf(variable) as string }])
    const written = variable.value
    const value = typeof written === 'string' ? written : ''
    const shown = written === undefined || typeof written === 'string'
    // A value of several lines takes a box of several, which it then stays.
    const [tall, setTall] = useState(value.includes('\n'))
    if (!tall && value.includes('\n')) setTall(true)
    const name = textOf(variable.key)
    const called = name || t('variables.unnamed')
    const change = changeOf(variable, published, t)
    const box = {
        className: canEdit ? 'input input--code edits' : 'input input--code',
        'data-value': name,
        'aria-label': t('variables.valueOf', { name: called }),
        'aria-invalid': found.some((issue) => issue.severity === 'error') || undefined,
        value,
        readOnly: !canEdit,
        maxLength: 2048,
        spellCheck: false,
        autoCapitalize: 'off',
        onChange: (event: { target: { value: string } }) => onValue(event.target.value)
    }

    return (
        <>
            <div className="varrow__name">
                <h2>
                    <code>{called}</code>
                </h2>
                {change && <span className="chip chip--off">{change}</span>}
            </div>
            <div className="varrow__value">
                {!shown ? (
                    <p className="soft">
                        {t('variables.notText')} <code>{canonicalJson(written)}</code>
                    </p>
                ) : (
                    <>
                        {tall ? <textarea {...box} rows={4} /> : <input {...box} />}
                        {canEdit && <code className="phone-only">{value}</code>}
                    </>
                )}
            </div>
            <div className="varrow__do">
                {canEdit && (
                    <Button
                        variant="quiet"
                        size="s"
                        className="edits"
                        data-rename
                        aria-label={t('variables.renameNamed', { name: called })}
                        onClick={onRename}
                    >
                        {t('variables.rename')}
                    </Button>
                )}
                {canEdit && (
                    <Button
                        variant="quiet"
                        size="s"
                        className="edits"
                        data-remove
                        aria-label={t('variables.removeNamed', { name: called })}
                        onClick={onRemove}
                    >
                        {t('variables.remove')}
                    </Button>
                )}
            </div>
            <div className="varrow__reads">
                {texts.length === 0 ? (
                    <p className="soft">{t(unsure ? 'variables.noneSeen' : 'variables.none')}</p>
                ) : (
                    <Button
                        variant="quiet"
                        size="s"
                        className="-ms-3"
                        aria-expanded={open}
                        aria-controls={open ? reads : undefined}
                        aria-label={t('variables.readsOf', { name: called, count: texts.length })}
                        onClick={() => setOpen(!open)}
                    >
                        {t('variables.reads', { count: texts.length })}
                    </Button>
                )}
                {open && texts.length > 0 && (
                    <div id={reads}>
                        <Places project={project} places={texts} />
                    </div>
                )}
                <Problems found={found} />
            </div>
        </>
    )
}

/** New or changed beside what is published; nothing where nothing was published yet. */
function changeOf(variable: Item, published: unknown, t: ReturnType<typeof useTranslation<'build'>>['t']) {
    if (published === undefined) return null

    const before = member(published, 'variables')
    const was = isItemList(before) ? before.find((each) => each.key === variable.key) : undefined
    if (!was) return t('variables.isNew')

    return canonicalJson(was.value ?? null) === canonicalJson(variable.value ?? null)
        ? null
        : t('variables.changed')
}

const OUTCOMES = {
    stops: 'variables.publishStops',
    warns: 'variables.publishWarns',
    silent: 'variables.publishSilent'
} as const

/** Asks before removing, with what reads it and what publishing then says of each. */
function Remove({
    builder,
    variable,
    variables,
    texts,
    others,
    onClose,
    onRemove
}: {
    builder: Builder
    variable: Item
    variables: readonly Item[]
    /** What reads its name. */
    texts: readonly Text[]
    /** What may read it without saying so. */
    others: readonly Place[]
    onClose: () => void
    onRemove: () => void
}) {
    const { t } = useTranslation('build')
    const name = textOf(variable.key)
    // Of two with one name, as a merge may leave, the other stays for what reads it.
    const twins = name ? variables.filter((each) => each !== variable && each.key === name) : []
    const said = (value: unknown) => canonicalJson(value ?? null)
    const alike = twins.every((each) => said(each.value) === said(variable.value))
    const lost = twins.length > 0 ? [] : texts
    const after = (outcome: Missing) => lost.filter((text) => whenMissing(text, name) === outcome)

    return (
        <Dialog
            title={t('variables.removeQuestion', { name: name || t('variables.unnamed') })}
            onClose={onClose}
            actions={
                <>
                    <Button onClick={onClose}>{t('variables.cancel')}</Button>
                    <Button variant="danger-main" disabled={!builder.canEdit} onClick={onRemove}>
                        {t('variables.remove')}
                    </Button>
                </>
            }
        >
            {texts.length === 0 ? (
                // As its row says it.
                <p>{t(others.length > 0 ? 'variables.noneSeen' : 'variables.none')}</p>
            ) : twins.length === 0 ? (
                <p>{t('variables.removeRead')}</p>
            ) : (
                <div>
                    <p>
                        {t(alike ? 'variables.removeSharedSame' : 'variables.removeSharedDiffers', { name })}
                    </p>
                    <Places project={builder.project} places={texts} />
                </div>
            )}
            {(['stops', 'warns', 'silent'] as const).map((outcome) => {
                const places = after(outcome)

                return places.length === 0 ? null : (
                    <div key={outcome}>
                        <p>{t(OUTCOMES[outcome])}</p>
                        <Places project={builder.project} places={places} />
                    </div>
                )
            })}
            {others.length > 0 && (
                <div>
                    <p>{t('variables.mayRead')}</p>
                    <Places project={builder.project} places={others} />
                </div>
            )}
        </Dialog>
    )
}

/** Why this is no name for a variable among these; undefined where it is one. */
function useNameProblem(name: string, others: readonly Item[]) {
    const { t } = useTranslation('build')
    if (!VAR_NAME.test(name)) return t('variables.nameWrong')

    return others.some((each) => each.key === name) ? t('variables.nameTaken', { name }) : undefined
}

/** A new name, written too wherever the old one is read. */
function Rename({
    builder,
    variable,
    variables,
    named,
    others,
    onClose,
    onRenamed
}: {
    builder: Builder
    variable: Item
    variables: readonly Item[]
    /** What reads each name. */
    named: ReadonlyMap<string, readonly Text[]>
    /** What may read it without saying so. */
    others: readonly Place[]
    onClose: () => void
    onRenamed: () => void
}) {
    const { t } = useTranslation('build')
    const { project, document: draft, canEdit, edit } = builder
    const form = useId()
    const from = textOf(variable.key)
    const [name, setName] = useState(from)
    const [tried, setTried] = useState(false)
    const [refused, setRefused] = useState<DraftWord>()
    const problem = useNameProblem(
        name,
        variables.filter((each) => each !== variable)
    )
    const reading = named.get(from) ?? []
    // Of two with one name, as a merge may leave, the other stays for what reads it.
    const shared = from !== '' && variables.some((each) => each !== variable && each.key === from)
    const rewriting = useMemo(
        () => renamer(draft, shared ? [] : reading, from),
        [draft, shared, reading, from]
    )
    const fresh = !problem && name !== from
    // Judged without a new name until one is typed, so that what stays is said from the start.
    const rewrite = rewriting(fresh ? name : from)
    const changed = shared ? [] : reading.filter((text) => !rewrite.left.includes(text))
    // What reads the new name already, and will read this variable.
    const taken = fresh ? (named.get(name) ?? []) : []

    const rename = (event: FormEvent) => {
        event.preventDefault()
        setTried(true)
        if (!canEdit || problem) return
        if (name === from) return onClose()

        const key = keyOf(variable) as string
        const edits = [...rewrite.edits, { path: ['variables', { key }, 'key'], value: name }]
        for (const { path, value } of edits) {
            const why = edit(path, value, 'choice')
            setRefused(why)
            if (why !== undefined) return
        }
        onRenamed()
    }

    return (
        <Dialog
            title={t('variables.renameTitle', { name: from || t('variables.unnamed') })}
            onClose={onClose}
            actions={
                <>
                    <Button onClick={onClose}>{t('variables.cancel')}</Button>
                    <Button type="submit" form={form} variant="main" disabled={!canEdit}>
                        {t('variables.rename')}
                    </Button>
                </>
            }
        >
            <form id={form} className="newrule" onSubmit={rename} noValidate>
                <Field
                    label={t('variables.newName')}
                    hint={t('variables.nameShape')}
                    className="input--code"
                    value={name}
                    maxLength={64}
                    spellCheck={false}
                    autoCapitalize="characters"
                    autoFocus
                    onChange={(event) => setName(event.target.value)}
                    error={tried ? problem : undefined}
                />
                {changed.length > 0 && (
                    <div>
                        <p>{t('variables.renameAlso')}</p>
                        <Places project={project} places={changed} />
                    </div>
                )}
                {rewrite.left.length > 0 && (
                    <div>
                        <p>{t('variables.renameLeft')}</p>
                        <Places project={project} places={rewrite.left} />
                    </div>
                )}
                {shared && reading.length > 0 && (
                    <div>
                        <p>{t('variables.renameShared', { name: from })}</p>
                        <Places project={project} places={reading} />
                    </div>
                )}
                {taken.length > 0 && (
                    <div>
                        <p>{t('variables.renameTakes', { name })}</p>
                        <Places project={project} places={taken} />
                    </div>
                )}
                {others.length > 0 && (
                    <div>
                        <p>{t('variables.renameMayRead')}</p>
                        <Places project={project} places={others} />
                    </div>
                )}
                {refused && (
                    <p role="alert" className="fault">
                        <ErrorIcon />
                        <span>{t(refused)}</span>
                    </p>
                )}
            </form>
        </Dialog>
    )
}

/** Its name and its value: what the name is cannot be told from anything else. */
function NewVariable({
    builder,
    variables,
    onClose,
    onMade
}: {
    builder: Builder
    variables: readonly Item[]
    onClose: () => void
    onMade: (name: string) => void
}) {
    const { t } = useTranslation('build')
    const { canEdit, edit } = builder
    const form = useId()
    const [name, setName] = useState('')
    const [value, setValue] = useState('')
    const [tried, setTried] = useState(false)
    const [refused, setRefused] = useState<DraftWord>()
    const problem = useNameProblem(name, variables)

    const create = (event: FormEvent) => {
        event.preventDefault()
        setTried(true)
        if (!canEdit || problem) return

        const why = edit(['variables'], [...variables, { key: name, value }], 'choice')
        setRefused(why)
        if (why === undefined) onMade(name)
    }

    return (
        <Dialog
            title={t('variables.new')}
            onClose={onClose}
            actions={
                <>
                    <Button onClick={onClose}>{t('variables.cancel')}</Button>
                    <Button type="submit" form={form} variant="main" disabled={!canEdit}>
                        {t('variables.create')}
                    </Button>
                </>
            }
        >
            <form id={form} className="newrule" onSubmit={create} noValidate>
                <Field
                    label={t('variables.name')}
                    hint={t('variables.nameShape')}
                    className="input--code"
                    value={name}
                    maxLength={64}
                    spellCheck={false}
                    autoCapitalize="characters"
                    autoFocus
                    onChange={(event) => setName(event.target.value)}
                    error={tried ? problem : undefined}
                />
                <Field
                    label={t('variables.value')}
                    hint={t('variables.notSecret')}
                    className="input--code"
                    value={value}
                    maxLength={2048}
                    spellCheck={false}
                    autoCapitalize="off"
                    onChange={(event) => setValue(event.target.value)}
                />
                {refused && (
                    <p role="alert" className="fault">
                        <ErrorIcon />
                        <span>{t(refused)}</span>
                    </p>
                )}
            </form>
        </Dialog>
    )
}
