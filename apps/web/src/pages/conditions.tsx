// SPDX-License-Identifier: Apache-2.0
// A condition as rows (04 §11.2): what to look at, how to compare, and with what. The rows are of a form
// that may hold one not filled in yet; whoever uses them decides when the condition is written.

import {
    type DeclaredFields,
    deploymentField,
    deploymentPlace,
    EVENT_FIELDS,
    plain,
    ROW_FIELDS,
    type RowField,
    type RowOp,
    type RowScope,
    rowKind,
    rowOps
} from '@grantgate/expression/rows'
import { Button, CloseIcon, PlusIcon } from '@grantgate/ui'
import { Link } from '@tanstack/react-router'
import type { TFunction } from 'i18next'
import { useId, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { environmentsOf, releaseTypesOf } from '../action-facts.ts'
import { declaredFieldsOf, type ReleaseField, releaseFieldLabel, releaseFieldsOf } from '../release-fields.ts'
import { ROUTED_EVENTS, ROUTED_STATUSES } from '../route-words.ts'
import {
    compared,
    type Form,
    type FormRow,
    isBare,
    isChosen,
    newKey,
    rowOf,
    takesList,
    takesNothing
} from '../rows-form.ts'
import {
    DEPLOYMENT_STATUSES,
    eventWord,
    opWord,
    SOURCE_WORDS,
    sourceWord,
    statusWord,
    subjectOf
} from '../rule-words.ts'
import { Choices } from './choices.tsx'
import { useFocusNext } from './order-buttons.tsx'

/** What each field is called in the list to choose from, by its key. */
const FIELD_KEYS = {
    'release.version.major': 'conditions.field.major',
    'release.version.minor': 'conditions.field.minor',
    'release.version.patch': 'conditions.field.patch',
    'release.version.prerelease': 'conditions.field.prerelease',
    'release.commit.branch': 'conditions.field.branch',
    'release.type': 'conditions.field.releaseType',
    'release.source': 'conditions.field.source',
    'environment.id': 'conditions.field.environment',
    'environment.protected': 'conditions.field.environmentProtection'
} as const satisfies Record<keyof typeof ROW_FIELDS, string>

const labelOf = (
    field: RowField,
    document: unknown,
    fields: readonly ReleaseField[],
    t: TFunction<'build'>
): string => {
    const place = deploymentPlace(field)
    if (place !== undefined) {
        const name = environmentsOf(document).find(({ id }) => id === place)?.name ?? place
        return t('conditions.field.deployment', { place: name })
    }
    if (field === 'event.type') return t('conditions.field.eventType')
    if (field === 'event.status') return t('conditions.field.eventStatus')
    // A route asks of the same things under `event`.
    const base = plain(field)

    return base.startsWith('release.fields.')
        ? releaseFieldLabel(fields, base)
        : ((key) => (key ? t(key) : field))(FIELD_KEYS[base as keyof typeof ROW_FIELDS])
}

/** What a row of this scope can look at, besides what the project declares. */
const builtIn = (scope: RowScope, document: unknown) => {
    // One for each environment a row can name.
    const places = [...new Set(environmentsOf(document).map(({ id }) => deploymentField(id)))].filter(
        (field) => deploymentPlace(field) !== undefined
    )
    const release = [...Object.keys(ROW_FIELDS), ...places]

    return (
        scope === 'event'
            ? [...Object.keys(EVENT_FIELDS), ...release.map((field) => `event.${field}`)]
            : release
    ) as RowField[]
}

const blank = (field: RowField, declared: DeclaredFields, key = newKey()): FormRow => ({
    key,
    field,
    op: (rowOps(field, declared)[0] ?? 'is') as RowOp,
    typed: '',
    chosen: []
})

/** The few values a field can be, with what the document calls them: each once, and none without an id. */
function optionsOf(
    field: RowField,
    document: unknown,
    fields: readonly ReleaseField[],
    t: TFunction<'build'>
) {
    // What an event can be is only what one is ever routed with.
    if (field === 'event.type') return ROUTED_EVENTS.map((id) => ({ id, name: eventWord(id, t) }))
    if (field === 'event.status') return ROUTED_STATUSES.map((id) => ({ id, name: statusWord(id) }))
    const base = plain(field)
    if (deploymentPlace(base) !== undefined) {
        return DEPLOYMENT_STATUSES.map((id) => ({ id, name: statusWord(id) }))
    }
    if (base.startsWith('release.fields.')) {
        const declared = fields.find((each) => each.field === base)

        return (declared?.options ?? []).map((option) => ({ id: option, name: option }))
    }
    const all =
        base === 'release.type'
            ? releaseTypesOf(document)
            : base === 'environment.id'
              ? environmentsOf(document)
              : Object.keys(SOURCE_WORDS).map((id) => ({ id, name: sourceWord(id, t) }))

    return [...new Map(all.filter(({ id }) => id).map((each) => [each.id, each])).values()]
}

/** How a change was made: typing is saved once it stops, a choice at once. */
export type Made = 'typing' | 'choice'

export function Conditions({
    project,
    form,
    document,
    declared: heldDeclared,
    describedBy,
    scope = 'release',
    onEveryRelease,
    onChange
}: {
    project: string
    form: Form
    /** For the names of the release types and environments a row can ask about. */
    document: unknown
    /** The kinds the rows were read with, while unfinished rows remain. */
    declared?: DeclaredFields
    /** What says what is wrong with the condition as a whole. */
    describedBy: string | undefined
    scope?: RowScope
    /** Offered where there is no row. */
    onEveryRelease?: () => void
    onChange: (form: Form, made: Made) => void
}) {
    const { t } = useTranslation('build')
    const list = useRef<HTMLFieldSetElement>(null)
    const focusNext = useFocusNext()
    const notes = useId()
    const declared = heldDeclared ?? declaredFieldsOf(document)
    const fields = releaseFieldsOf(document)
    const projectFields = fields.map((each) => ({
        ...each,
        name: (scope === 'event' ? `event.${each.field}` : each.field) as RowField
    }))
    const grant = builtIn(scope, document)
    const known = [...grant, ...projectFields.map((each) => each.name)]
    const { join, rows } = form
    const change = (next: FormRow[], made: Made = 'choice') => onChange({ ...form, rows: next }, made)
    const set = (row: FormRow, made?: Made) =>
        change(
            rows.map((each) => (each.key === row.key ? row : each)),
            made
        )

    const add = () => {
        focusNext(() => [...(list.current?.querySelectorAll<HTMLElement>('[data-field]') ?? [])].at(-1))
        change([...rows, blank(scope === 'event' ? 'event.type' : 'release.version.patch', declared)])
    }
    const remove = (at: number) => {
        // The one in its place then, or the last; the button that adds one where none is left.
        focusNext(() => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-remove]') ?? [])]
            return (
                left[Math.min(at, left.length - 1)] ?? list.current?.querySelector<HTMLElement>('[data-add]')
            )
        })
        change(rows.filter((_, place) => place !== at))
    }

    return (
        <fieldset className="conds" ref={list} aria-describedby={describedBy}>
            <legend className="sr-only">{t('conditions.legend')}</legend>
            {rows.length > 1 && (
                <select
                    className="input conds__join"
                    aria-label={t('conditions.join')}
                    value={join}
                    onChange={(event) =>
                        onChange({ ...form, join: event.target.value as Form['join'] }, 'choice')
                    }
                >
                    <option value="all">{t('conditions.allTrue')}</option>
                    <option value="any">{t('conditions.anyTrue')}</option>
                </select>
            )}
            <ul className="conds__rows">
                {rows.map((row, at) => (
                    <li key={row.key} className="cond">
                        <span className="cond__join">
                            {t(
                                at === 0
                                    ? 'conditions.if'
                                    : join === 'all'
                                      ? 'conditions.and'
                                      : 'conditions.or'
                            )}
                        </span>
                        <select
                            className="input"
                            data-field
                            aria-label={t('conditions.whatLooks', { number: at + 1 })}
                            value={row.field}
                            onChange={(event) =>
                                set(blank(event.target.value as RowField, declared, row.key))
                            }
                        >
                            <optgroup label={t('conditions.grantFields')}>
                                {grant.map((field) => (
                                    <option key={field} value={field}>
                                        {labelOf(field, document, fields, t)}
                                    </option>
                                ))}
                            </optgroup>
                            {fields.length > 0 && (
                                <optgroup label={t('conditions.projectFields')}>
                                    {projectFields.map((each) => (
                                        <option key={each.name} value={each.name}>
                                            {each.label}
                                        </option>
                                    ))}
                                </optgroup>
                            )}
                            {!known.includes(row.field) && (
                                <option value={row.field}>
                                    {t('conditions.missingValue', { value: row.field })}
                                </option>
                            )}
                        </select>
                        <select
                            className="input"
                            aria-label={t('conditions.howCompares', { number: at + 1 })}
                            value={row.op}
                            onChange={(event) => set(compared(row, event.target.value as RowOp, declared))}
                        >
                            {rowOps(row.field, declared).map((op) => (
                                <option key={op} value={op}>
                                    {opWord(op, t)}
                                </option>
                            ))}
                            {!rowOps(row.field, declared).includes(row.op) && (
                                <option value={row.op}>
                                    {t('conditions.missingValue', { value: row.op })}
                                </option>
                            )}
                        </select>
                        <Value
                            row={row}
                            place={at + 1}
                            document={document}
                            fields={fields}
                            declared={declared}
                            noteId={rowOf(row, declared) ? undefined : `${notes}-${row.key}`}
                            onChange={set}
                        />
                        <button
                            type="button"
                            className="iconbtn cond__remove"
                            data-remove
                            aria-label={t('conditions.remove', { number: at + 1 })}
                            onClick={() => remove(at)}
                        >
                            <CloseIcon />
                        </button>
                        <Note
                            id={`${notes}-${row.key}`}
                            project={project}
                            row={row}
                            document={document}
                            fields={fields}
                            declared={declared}
                            bare={isBare(form, at, declared)}
                            none={
                                isChosen(row.field, declared) &&
                                !optionsOf(row.field, document, fields, t).length
                            }
                            onChange={(tested) => {
                                // The button goes with the note: on to the row's first field.
                                focusNext(
                                    () => list.current?.querySelectorAll<HTMLElement>('[data-field]')[at]
                                )
                                set(tested)
                            }}
                        />
                    </li>
                ))}
            </ul>
            <p className="conds__do edits">
                <Button size="s" data-add onClick={add}>
                    <PlusIcon />
                    {t('conditions.condition')}
                </Button>
                {rows.length === 0 && onEveryRelease && (
                    <Button
                        size="s"
                        onClick={() => {
                            focusNext(() => list.current?.querySelector<HTMLElement>('[data-add]'))
                            onEveryRelease()
                        }}
                    >
                        {t(
                            scope === 'event'
                                ? 'conditions.everyEventButton'
                                : 'conditions.everyReleaseButton'
                        )}
                    </Button>
                )}
            </p>
        </fieldset>
    )
}

function Value({
    row,
    place,
    document,
    fields,
    declared,
    noteId,
    onChange
}: {
    row: FormRow
    place: number
    document: unknown
    fields: readonly ReleaseField[]
    declared: DeclaredFields
    /** Of the note under an unfinished row. */
    noteId: string | undefined
    onChange: (row: FormRow, made?: Made) => void
}) {
    const { t } = useTranslation('build')
    const label = t('conditions.valueOf', { place })
    const help = useId()

    const wrong = noteId ? { 'aria-invalid': true, 'aria-describedby': noteId } : {}

    if (takesNothing(row.op)) return <span />
    if (isChosen(row.field, declared)) {
        const options = optionsOf(row.field, document, fields, t)

        if (takesList(row.op)) {
            return (
                <Choices
                    legend={label}
                    options={options}
                    chosen={row.chosen}
                    describedBy={noteId}
                    onChoose={(chosen) => onChange({ ...row, chosen })}
                />
            )
        }

        return (
            <select
                className="input"
                aria-label={label}
                {...wrong}
                value={row.typed}
                onChange={(event) => onChange({ ...row, typed: event.target.value })}
            >
                <option value="">{t('conditions.chooseOne')}</option>
                {options.map((option) => (
                    <option key={option.id} value={option.id}>
                        {option.name}
                    </option>
                ))}
                {row.typed && !options.some((option) => option.id === row.typed) && (
                    <option value={row.typed}>{t('conditions.missingValue', { value: row.typed })}</option>
                )}
            </select>
        )
    }
    if (takesList(row.op)) {
        return (
            <div className="control">
                <textarea
                    className="input"
                    aria-label={label}
                    {...wrong}
                    aria-describedby={noteId ? `${help} ${noteId}` : help}
                    rows={2}
                    spellCheck={false}
                    value={row.typed}
                    onChange={(event) => onChange({ ...row, typed: event.target.value }, 'typing')}
                />
                <p className="help" id={help}>
                    {t('conditions.onePerLine')}
                </p>
            </div>
        )
    }

    return (
        <input
            className="input"
            aria-label={label}
            {...wrong}
            inputMode={
                !plain(row.field).startsWith('release.fields.') && rowKind(row.field, declared) === 'number'
                    ? 'numeric'
                    : undefined
            }
            spellCheck={false}
            value={row.typed}
            onChange={(event) => onChange({ ...row, typed: event.target.value }, 'typing')}
        />
    )
}

/** Under a row: what it still lacks, or what a row written by hand does not test. */
function Note({
    id,
    project,
    row,
    document,
    fields,
    declared,
    bare,
    none,
    onChange
}: {
    id: string
    project: string
    row: FormRow
    document: unknown
    fields: readonly ReleaseField[]
    declared: DeclaredFields
    bare: boolean
    /** The project has nothing this row could choose. */
    none: boolean
    onChange: (row: FormRow) => void
}) {
    const { t } = useTranslation('build')
    if (!rowOf(row, declared) && none) {
        const label = labelOf(row.field, document, fields, t)

        return (
            <p className="cond__note fault" id={id}>
                {t(
                    plain(row.field).startsWith('release.fields.')
                        ? 'conditions.noOptions'
                        : 'conditions.noProject',
                    { label }
                )}{' '}
                <Link to="/projects/$project" params={{ project }} className="underline">
                    {t('conditions.configLink')}
                </Link>
                .
            </p>
        )
    }
    if (!rowOf(row, declared)) {
        const ops = rowOps(row.field, declared)

        return (
            <p className="cond__note fault" id={id}>
                {!ops.length
                    ? t('conditions.notDeclared')
                    : !ops.includes(row.op)
                      ? t('conditions.notAvailable')
                      : rowKind(row.field, declared) === 'number' && row.typed.trim()
                        ? t(
                              plain(row.field).startsWith('release.fields.')
                                  ? 'conditions.writeNumberField'
                                  : 'conditions.writeNumber'
                          )
                        : t('conditions.giveValue')}
            </p>
        )
    }
    if (!bare) return null

    const { unguarded, ...tested } = row

    return (
        <p className="cond__note soft">
            {t('conditions.bare', {
                what: plain(row.field).startsWith('release.fields.')
                    ? labelOf(row.field, document, fields, t)
                    : subjectOf(row.field, t)
            })}{' '}
            <Button variant="quiet" size="s" className="edits" onClick={() => onChange(tested)}>
                {t('conditions.addTest')}
            </Button>
        </p>
    )
}
