// SPDX-License-Identifier: Apache-2.0
// A condition as the rows of a form holds them: what is typed, finished or not. Only the text of the
// condition is kept in a draft, and it is written once every row says something.

import {
    type ConditionRow,
    type ConditionRows,
    type Refused,
    ROW_FIELDS,
    type RowField,
    type RowOp,
    readRows,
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
const REFUSALS: Record<Exclude<Refused['refused'], 'field'> | 'group', string> = {
    mistake: 'It has a mistake: mend it as an expression.',
    long: 'It is too long for rows.',
    comment: 'It has a comment, which rows would drop.',
    brackets: 'It has brackets that rows would not keep.',
    deeper: 'It has brackets inside brackets.',
    shape: 'It asks something no row can, such as a function or a calculation.',
    written: 'It is written in a way rows would change.',
    group: 'It has rows in brackets, which are edited as an expression for now.'
}
const UNHELD = 'It compares with a value a box here cannot hold, such as an empty text.'

export type Shown = { form: Form } | { refused: string }

let keys = 0
export const newKey = () => ++keys

export const takesList = (op: RowOp) => op === 'one_of' || op === 'not_one_of'
export const takesNothing = (op: RowOp) => ['empty', 'not_empty', 'yes', 'no'].includes(op)
/** Whether the values of a field are a few known ones, which are chosen and not typed. */
export const isChosen = (field: RowField) => ROW_FIELDS[field] === 'choice'

function formRow({ field, op, value, covered, unguarded }: ConditionRow): FormRow {
    const several = Array.isArray(value)

    return {
        key: newKey(),
        field,
        op,
        typed: several ? (isChosen(field) ? '' : value.join('\n')) : String(value ?? ''),
        chosen: several && isChosen(field) ? value : [],
        ...(covered && { covered }),
        ...(unguarded && { unguarded })
    }
}

export function shownAsRows(text: string): Shown {
    const read = readRows(text)

    if (!('rows' in read)) {
        return {
            refused:
                read.refused === 'field'
                    ? `It reads \`${read.name}\`, which no row can ask about.`
                    : REFUSALS[read.refused]
        }
    }

    const { join, items } = read.rows
    const rows = items.flatMap((item) => ('group' in item ? [] : [item]))

    if (rows.length < items.length) return { refused: REFUSALS.group }

    const form = { text, join, rows: rows.map(formRow) }
    // Shown only where the boxes, untouched, say the same: they trim, have no line breaks and nothing empty.
    const said = textOfForm(form)
    const was = writeRows(read.rows)
    const held =
        !rows.length ||
        ('text' in said &&
            'source' in was &&
            said.text === was.source &&
            !rows.some(({ value }) => [value].flat().some((each) => /[\r\n]/.test(String(each)))))

    return held ? { form } : { refused: UNHELD }
}

const lines = (typed: string) =>
    typed
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)

/** The row a form row says, once it says one. */
export function rowOf({ field, op, typed, chosen, covered, unguarded }: FormRow): ConditionRow | undefined {
    const marks = { ...(covered && { covered }), ...(unguarded && { unguarded }) }
    const row = (value?: unknown) =>
        ({ field, op, ...(value !== undefined && { value }), ...marks }) as ConditionRow

    if (takesNothing(op)) return row()
    if (takesList(op)) {
        const values = isChosen(field) ? chosen : lines(typed)
        return values.length ? row(values) : undefined
    }
    if (ROW_FIELDS[field] !== 'number') return typed ? row(typed) : undefined

    const number = /^\s*\d+\s*$/.test(typed) ? Number(typed) : Number.NaN

    return Number.isSafeInteger(number) ? row(number) : undefined
}

export type Said =
    /** With the rows as written: one may have been given its test. */
    | { text: string; rows: FormRow[] }
    /** `at` is the place of the first row that says nothing yet. */
    | { why: 'unfinished'; at: number }
    | { why: 'long' }

/** The condition the form says now, or why it says none yet. */
export function textOfForm({ text, join, rows }: Form): Said {
    // No row is no condition, which publishing refuses; `true` stays where it was chosen.
    if (!rows.length) return { text: text.trim() === 'true' ? text : '', rows }

    const found = rows.map(rowOf)
    const at = found.indexOf(undefined)
    if (at >= 0) return { why: 'unfinished', at }

    const items = found as ConditionRow[]
    let written = writeRows({ join, items })
    let kept = rows
    // Some rows written without their test do not read as rows again: then each gets one.
    if ('source' in written && !('rows' in readRows(written.source))) {
        written = writeRows({ join, items: items.map(({ unguarded, ...row }) => row as ConditionRow) })
        kept = rows.map(({ unguarded, ...row }) => row)
    }

    return 'source' in written ? { text: written.source, rows: kept } : { why: 'long' }
}

/** Whether a row fails where there is nothing to read: written without its test, with none before it. */
export function isBare({ join, rows }: Form, at: number): boolean {
    const row = rows[at] && rowOf(rows[at])
    if (!row?.unguarded) return false

    const before = rows.slice(0, at).flatMap((each) => rowOf(each) ?? [])
    const { unguarded, ...tested } = row
    const written = (last: ConditionRow) => JSON.stringify(writeRows({ join, items: [...before, last] }))

    // Behind a test made before it, a row is written the same with the mark and without.
    return written(row) !== written({ ...tested, covered: true } as ConditionRow)
}

/** Compared another way, keeping what was typed or chosen where it still fits. */
export function compared(row: FormRow, op: RowOp): FormRow {
    const listed = takesList(op)

    if (!isChosen(row.field)) {
        // A box of one value keeps the first of the lines.
        const one = !listed && !takesNothing(op) && row.typed.includes('\n')
        return { ...row, op, typed: one ? (lines(row.typed)[0] ?? '') : row.typed }
    }
    if (listed === takesList(row.op)) return { ...row, op }

    return listed
        ? { ...row, op, typed: '', chosen: row.typed ? [row.typed] : [] }
        : { ...row, op, typed: row.chosen[0] ?? '', chosen: [] }
}
