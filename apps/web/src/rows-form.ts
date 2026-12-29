// SPDX-License-Identifier: Apache-2.0
// A condition as the rows of a form holds them: what is typed, finished or not. Only the text of the
// condition is kept in a draft, and it is written once every row says something.

import {
    type ConditionRow,
    type ConditionRows,
    type DeclaredFields,
    isDeclaredNumber,
    type Refused,
    type RowField,
    type RowOp,
    type RowScope,
    readRows,
    rowKind,
    rowOps,
    writeRows
} from '@grantgate/expression/rows'

export interface FormRow {
    /** Its own among the rows of a form, for a row to stay itself as others come and go. */
    key: number
    field: RowField
    op: RowOp
    /** What is typed, or the one choice made; a value to a line where a text row takes several. */
    typed: string
    /** What is ticked, where a row takes several of a few. */
    chosen: string[]
    covered?: true
    unguarded?: true
}

export interface Form {
    /** The condition the rows stand for. */
    text: string
    join: ConditionRows['join']
    rows: FormRow[]
}

/** Why a condition is not shown as rows: it stays an expression. */
export type RefusalKey =
    | 'conditions.mistake'
    | 'conditions.long'
    | 'conditions.comment'
    | 'conditions.brackets'
    | 'conditions.deeper'
    | 'conditions.shape'
    | 'conditions.written'
    | 'conditions.group'
    | 'conditions.unheld'
    | 'conditions.refusedField'

const REFUSAL_KEYS: Record<Exclude<Refused['refused'], 'field'> | 'group', RefusalKey> = {
    mistake: 'conditions.mistake',
    long: 'conditions.long',
    comment: 'conditions.comment',
    brackets: 'conditions.brackets',
    deeper: 'conditions.deeper',
    shape: 'conditions.shape',
    written: 'conditions.written',
    group: 'conditions.group'
}

export type Shown = { form: Form } | { refused: RefusalKey; name?: string }

let keys = 0
export const newKey = () => ++keys

export const takesList = (op: RowOp) => op === 'one_of' || op === 'not_one_of'
export const takesNothing = (op: RowOp) => ['empty', 'not_empty', 'yes', 'no'].includes(op)
/** Whether the values of a field are a few known ones, which are chosen and not typed. */
export const isChosen = (field: RowField, declared: DeclaredFields = {}) =>
    rowKind(field, declared) === 'choice'

function formRow({ field, op, value, covered, unguarded }: ConditionRow, declared: DeclaredFields): FormRow {
    const several = Array.isArray(value)

    return {
        key: newKey(),
        field,
        op,
        typed: several ? (isChosen(field, declared) ? '' : value.join('\n')) : String(value ?? ''),
        chosen: several && isChosen(field, declared) ? value : [],
        ...(covered && { covered }),
        ...(unguarded && { unguarded })
    }
}

export function shownAsRows(text: string, declared: DeclaredFields = {}, scope: RowScope = 'release'): Shown {
    const read = readRows(text, declared, scope)

    if (!('rows' in read)) {
        return read.refused === 'field'
            ? { refused: 'conditions.refusedField', name: read.name }
            : { refused: REFUSAL_KEYS[read.refused] }
    }

    const { join, items } = read.rows
    const rows = items.flatMap((item) => ('group' in item ? [] : [item]))

    if (rows.length < items.length) return { refused: REFUSAL_KEYS.group }

    const form = { text, join, rows: rows.map((row) => formRow(row, declared)) }
    // Shown only where the boxes, untouched, say the same: they trim, have no line breaks and nothing empty.
    const said = textOfForm(form, declared, scope)
    const was = writeRows(read.rows, declared)
    const held =
        !rows.length ||
        ('text' in said &&
            'source' in was &&
            said.text === was.source &&
            !rows.some(({ value }) => [value].flat().some((each) => /[\r\n]/.test(String(each)))))

    return held ? { form } : { refused: 'conditions.unheld' }
}

const lines = (typed: string) =>
    typed
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)

/** The row a form row says, once it says one. */
export function rowOf(
    { field, op, typed, chosen, covered, unguarded }: FormRow,
    declared: DeclaredFields = {}
): ConditionRow | undefined {
    const marks = { ...(covered && { covered }), ...(unguarded && { unguarded }) }
    const row = (value?: unknown) =>
        ({ field, op, ...(value !== undefined && { value }), ...marks }) as ConditionRow

    // A field dropped or retyped since the rows were read cannot keep an operator it no longer takes.
    if (!rowOps(field, declared).includes(op)) return undefined
    if (takesNothing(op)) return row()
    if (takesList(op)) {
        const values = isChosen(field, declared) ? chosen : lines(typed)
        return values.length ? row(values) : undefined
    }
    if (rowKind(field, declared) !== 'number') return typed ? row(typed) : undefined

    const project = field.startsWith('release.fields.')
    const number = (project ? /^\s*-?(?:\d+\.?\d*|\.\d+)\s*$/ : /^\s*\d+\s*$/).test(typed)
        ? Number(typed)
        : Number.NaN

    // A decimal rounded by Number() to an integer, or a whole beyond the safe range, is not what was typed.
    const whole = /^\s*-?\d+(?:\.0*)?\s*$/.test(typed)
    const fractional = /^\s*-?(?:\d+\.\d*[1-9]\d*|\.\d*[1-9]\d*)\s*$/.test(typed)
    const exactWhole = !(fractional && Number.isInteger(number)) && (!whole || Number.isSafeInteger(number))

    return (project ? exactWhole && isDeclaredNumber(number) : Number.isSafeInteger(number) && number >= 0)
        ? row(number)
        : undefined
}

export type Said =
    /** With the rows as written: one may have been given its test. */
    | { text: string; rows: FormRow[] }
    /** `at` is the place of the first row that says nothing yet. */
    | { why: 'unfinished'; at: number }
    | { why: 'long' }

/** The condition the form says now, or why it says none yet. */
export function textOfForm(
    { text, join, rows }: Form,
    declared: DeclaredFields = {},
    scope: RowScope = 'release'
): Said {
    // No row is no condition, which publishing refuses; `true` stays where it was chosen.
    if (!rows.length) return { text: text.trim() === 'true' ? text : '', rows }

    const found = rows.map((row) => rowOf(row, declared))
    const at = found.indexOf(undefined)
    if (at >= 0) return { why: 'unfinished', at }

    const items = found as ConditionRow[]
    let written = writeRows({ join, items }, declared)
    let kept = rows
    // Some rows written without their test do not read as rows again: then each gets one.
    if ('source' in written && !('rows' in readRows(written.source, declared, scope))) {
        written = writeRows(
            { join, items: items.map(({ unguarded, ...row }) => row as ConditionRow) },
            declared
        )
        kept = rows.map(({ unguarded, ...row }) => row)
    }

    return 'source' in written ? { text: written.source, rows: kept } : { why: 'long' }
}

/** Whether a row fails where there is nothing to read: written without its test, with none before it. */
export function isBare({ join, rows }: Form, at: number, declared: DeclaredFields = {}): boolean {
    const row = rows[at] && rowOf(rows[at], declared)
    if (!row?.unguarded) return false

    const before = rows.slice(0, at).flatMap((each) => rowOf(each, declared) ?? [])
    const { unguarded, ...tested } = row
    const written = (last: ConditionRow) =>
        JSON.stringify(writeRows({ join, items: [...before, last] }, declared))

    // Behind a test made before it, a row is written the same with the mark and without.
    return written(row) !== written({ ...tested, covered: true } as ConditionRow)
}

/** Compared another way, keeping what was typed or chosen where it still fits. */
export function compared(row: FormRow, op: RowOp, declared: DeclaredFields = {}): FormRow {
    const listed = takesList(op)

    if (!isChosen(row.field, declared)) {
        // A box of one value keeps the first of the lines.
        const one = !listed && !takesNothing(op) && row.typed.includes('\n')
        return { ...row, op, typed: one ? (lines(row.typed)[0] ?? '') : row.typed }
    }
    if (listed === takesList(row.op)) return { ...row, op }

    return listed
        ? { ...row, op, typed: '', chosen: row.typed ? [row.typed] : [] }
        : { ...row, op, typed: row.chosen[0] ?? '', chosen: [] }
}
