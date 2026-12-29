// SPDX-License-Identifier: Apache-2.0
// The values that actions, rules and cards share (04 §14.1). A variable is part of the draft, so anyone in
// the organization can read it: it is no place for a secret.

import { canonicalJson, LIMITS, VAR_NAME } from '@grantgate/config-model'
import { Button, ErrorIcon, Field, PlusIcon } from '@grantgate/ui'
import { type FormEvent, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Dialog } from '../dialog.tsx'
import { isItemList, keyOf, member, type Path } from '../draft-document.ts'
import { issuesAt } from '../draft-issues.ts'
import type { DraftWord } from '../draft-saver.ts'
import { textOf } from '../environment-facts.ts'
import { type Builder, useBuilder } from './configure.tsx'
import { useFocusNext } from './order-buttons.tsx'
import { Problems } from './problems.tsx'

type Item = Record<string, unknown>

export function ProjectVariables() {
    const { t } = useTranslation('build')
    const builder = useBuilder()
    const { document: draft, canEdit, edit } = builder
    const written = member(draft, 'variables')
    // Written as something else, on the JSON page: not to be shown as no variables.
    const unreadable = written !== undefined && !isItemList(written)
    const variables = isItemList(written) ? written : []
    const [adding, setAdding] = useState(false)
    const [refused, setRefused] = useState<DraftWord>()
    const list = useRef<HTMLUListElement>(null)
    const heading = useRef<HTMLHeadingElement>(null)
    const focusNext = useFocusNext()
    const full = variables.length >= LIMITS.variables

    const change = (path: Path, value: unknown, kind: 'typing' | 'choice' = 'choice') => {
        const no = edit(path, value, kind)
        setRefused(no)

        return !no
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
                                    onValue={(value) =>
                                        change(['variables', { key }, 'value'], value, 'typing')
                                    }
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
        </div>
    )
}

/** Its name, its value, and what is wrong with it. */
function Row({
    builder,
    variable,
    onValue
}: {
    builder: Builder
    variable: Item
    onValue: (value: string) => void
}) {
    const { t } = useTranslation('build')
    const { canEdit, published } = builder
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
            <div className="varrow__more">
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
    const problem = !VAR_NAME.test(name)
        ? t('variables.nameWrong')
        : variables.some((each) => each.key === name)
          ? t('variables.nameTaken', { name })
          : undefined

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
