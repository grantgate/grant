// SPDX-License-Identifier: Apache-2.0
// A condition as rows (04 §11.2): what to look at, how to compare, and with what. The rows are of a form
// that may hold one not filled in yet; whoever uses them decides when the condition is written.

import {
    type DeclaredFields,
    ROW_FIELDS,
    type RowField,
    type RowOp,
    rowKind,
    rowOps
} from '@grantgate/expression/rows'
import { Button, CloseIcon, PlusIcon } from '@grantgate/ui'
import { Link } from '@tanstack/react-router'
import { useId, useRef } from 'react'
import { environmentsOf, releaseTypesOf } from '../action-facts.ts'
import { declaredFieldsOf, type ReleaseField, releaseFieldLabel, releaseFieldsOf } from '../release-fields.ts'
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
import { OP_WORDS, SOURCE_WORDS, subjectOf } from '../rule-words.ts'
import { Choices } from './choices.tsx'
import { useFocusNext } from './order-buttons.tsx'

/** What each field is called in the list to choose from. */
const FIELDS: Record<keyof typeof ROW_FIELDS, string> = {
    'release.version.major': 'major',
    'release.version.minor': 'minor',
    'release.version.patch': 'patch',
    'release.version.prerelease': 'prerelease',
    'release.commit.branch': 'branch',
    'release.type': 'release type',
    'release.source': 'source',
    'environment.id': 'environment',
    'environment.protected': 'environment protection'
}

const labelOf = (field: RowField, fields: readonly ReleaseField[]) =>
    field.startsWith('release.fields.')
        ? releaseFieldLabel(fields, field)
        : (FIELDS[field as keyof typeof ROW_FIELDS] ?? field)

const blank = (field: RowField, declared: DeclaredFields, key = newKey()): FormRow => ({
    key,
    field,
    op: (rowOps(field, declared)[0] ?? 'is') as RowOp,
    typed: '',
    chosen: []
})

/** The few values a field can be, with what the document calls them: each once, and none without an id. */
function optionsOf(field: RowField, document: unknown, fields: readonly ReleaseField[]) {
    if (field.startsWith('release.fields.')) {
        const declared = fields.find((each) => each.field === field)

        return (declared?.options ?? []).map((option) => ({ id: option, name: option }))
    }
    const all =
        field === 'release.type'
            ? releaseTypesOf(document)
            : field === 'environment.id'
              ? environmentsOf(document)
              : Object.entries(SOURCE_WORDS).map(([id, name]) => ({ id, name }))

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
    /** Offered where there is no row. */
    onEveryRelease?: () => void
    onChange: (form: Form, made: Made) => void
}) {
    const list = useRef<HTMLFieldSetElement>(null)
    const focusNext = useFocusNext()
    const notes = useId()
    const declared = heldDeclared ?? declaredFieldsOf(document)
    const fields = releaseFieldsOf(document)
    const { join, rows } = form
    const change = (next: FormRow[], made: Made = 'choice') => onChange({ ...form, rows: next }, made)
    const set = (row: FormRow, made?: Made) =>
        change(
            rows.map((each) => (each.key === row.key ? row : each)),
            made
        )

    const add = () => {
        focusNext(() => [...(list.current?.querySelectorAll<HTMLElement>('[data-field]') ?? [])].at(-1))
        change([...rows, blank('release.version.patch', declared)])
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
            <legend className="sr-only">Conditions</legend>
            {rows.length > 1 && (
                <select
                    className="input conds__join"
                    aria-label="How conditions join"
                    value={join}
                    onChange={(event) =>
                        onChange({ ...form, join: event.target.value as Form['join'] }, 'choice')
                    }
                >
                    <option value="all">All of these are true</option>
                    <option value="any">Any of these is true</option>
                </select>
            )}
            <ul className="conds__rows">
                {rows.map((row, at) => (
                    <li key={row.key} className="cond">
                        <span className="cond__join">{at === 0 ? 'If' : join === 'all' ? 'and' : 'or'}</span>
                        <select
                            className="input"
                            data-field
                            aria-label={`What condition ${at + 1} looks at`}
                            value={row.field}
                            onChange={(event) =>
                                set(blank(event.target.value as RowField, declared, row.key))
                            }
                        >
                            <optgroup label="Grant’s fields">
                                {Object.keys(ROW_FIELDS).map((field) => (
                                    <option key={field} value={field}>
                                        {labelOf(field as RowField, fields)}
                                    </option>
                                ))}
                            </optgroup>
                            {fields.length > 0 && (
                                <optgroup label="Project release fields">
                                    {fields.map((each) => (
                                        <option key={each.field} value={each.field}>
                                            {each.label}
                                        </option>
                                    ))}
                                </optgroup>
                            )}
                            {![...Object.keys(ROW_FIELDS), ...fields.map((each) => each.field)].includes(
                                row.field
                            ) && <option value={row.field}>missing: {row.field}</option>}
                        </select>
                        <select
                            className="input"
                            aria-label={`How condition ${at + 1} compares`}
                            value={row.op}
                            onChange={(event) => set(compared(row, event.target.value as RowOp, declared))}
                        >
                            {rowOps(row.field, declared).map((op) => (
                                <option key={op} value={op}>
                                    {OP_WORDS[op]}
                                </option>
                            ))}
                            {!rowOps(row.field, declared).includes(row.op) && (
                                <option value={row.op}>missing: {row.op}</option>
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
                            aria-label={`Remove condition ${at + 1}`}
                            onClick={() => remove(at)}
                        >
                            <CloseIcon />
                        </button>
                        <Note
                            id={`${notes}-${row.key}`}
                            project={project}
                            row={row}
                            fields={fields}
                            declared={declared}
                            bare={isBare(form, at, declared)}
                            none={
                                isChosen(row.field, declared) &&
                                !optionsOf(row.field, document, fields).length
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
                    Condition
                </Button>
                {rows.length === 0 && onEveryRelease && (
                    <Button
                        size="s"
                        onClick={() => {
                            focusNext(() => list.current?.querySelector<HTMLElement>('[data-add]'))
                            onEveryRelease()
                        }}
                    >
                        Every release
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
    const label = `Value of condition ${place}`
    const help = useId()

    const wrong = noteId ? { 'aria-invalid': true, 'aria-describedby': noteId } : {}

    if (takesNothing(row.op)) return <span />
    if (isChosen(row.field, declared)) {
        const options = optionsOf(row.field, document, fields)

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
                <option value="">Choose one</option>
                {options.map((option) => (
                    <option key={option.id} value={option.id}>
                        {option.name}
                    </option>
                ))}
                {row.typed && !options.some((option) => option.id === row.typed) && (
                    <option value={row.typed}>missing: {row.typed}</option>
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
                    One to a line.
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
                !row.field.startsWith('release.fields.') && rowKind(row.field, declared) === 'number'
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
    fields,
    declared,
    bare,
    none,
    onChange
}: {
    id: string
    project: string
    row: FormRow
    fields: readonly ReleaseField[]
    declared: DeclaredFields
    bare: boolean
    /** The project has nothing this row could choose. */
    none: boolean
    onChange: (row: FormRow) => void
}) {
    if (!rowOf(row, declared) && none) {
        const label = labelOf(row.field, fields)

        return (
            <p className="cond__note fault" id={id}>
                {row.field.startsWith('release.fields.')
                    ? `${label} has no options yet: add one under `
                    : `The project has no ${label} yet: add one under `}
                <Link to="/projects/$project" params={{ project }} className="underline">
                    Configuration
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
                    ? 'That field is not declared here: choose another.'
                    : !ops.includes(row.op)
                      ? 'That comparison is not available for this field: choose another.'
                      : rowKind(row.field, declared) === 'number' && row.typed.trim()
                        ? row.field.startsWith('release.fields.')
                            ? 'Write a number, such as 3 or -0.5.'
                            : 'Write a whole number, 0 or more.'
                        : 'Give it a value.'}
            </p>
        )
    }
    if (!bare) return null

    const { unguarded, ...tested } = row

    return (
        <p className="cond__note soft">
            Where there is no{' '}
            {row.field.startsWith('release.fields.') ? labelOf(row.field, fields) : subjectOf(row.field)},
            this cannot be judged.{' '}
            <Button variant="quiet" size="s" className="edits" onClick={() => onChange(tested)}>
                Add the test for a missing value
            </Button>
        </p>
    )
}
