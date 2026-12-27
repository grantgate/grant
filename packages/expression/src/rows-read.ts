// SPDX-License-Identifier: Apache-2.0
// The text of a condition read back as rows. Only the text is kept: rows are read from it each time, and are
// offered only where writing them again gives the same text, so a change to a row loses nothing else.

import { parse } from '@marcbachmann/cel-js'
import {
    type ConditionRow,
    type ConditionRows,
    guardOf,
    including,
    isText,
    METHODS,
    NOTHING,
    NULLABLE,
    ROW_FIELDS,
    type RowField,
    type RowKind,
    SOURCE_CHARS,
    SYMBOLS,
    textOf
} from './rows-write.ts'

/** A node of the parsed tree. */
type Node = { op: string; args: unknown }

/** Why a condition has no rows. */
export type RowsRefused =
    /** It cannot be parsed. Whether one that parses also compiles is not looked at. */
    | 'mistake'
    /** Longer than a condition may be. */
    | 'long'
    | 'comment'
    /** Brackets that rows would not write. */
    | 'brackets'
    /** Groups inside groups. */
    | 'deeper'
    /** A name no row can read; `name` says which. */
    | 'field'
    /** Something no row can ask: a function, a sum, a `!` before anything but a yes-or-no or a list. */
    | 'shape'
    /** What a row can ask, written another way than a row writes it. */
    | 'written'

export interface Refused {
    refused: RowsRefused
    name?: string
}

export type ReadRows = { rows: ConditionRows } | Refused

/** CEL's blanks: a no-break space is none of them. */
const BLANK = /^[ \t\r\n]*$/

/** Blanks, a comment, a text in three quotes, in two or one, an operator, a word, or any other character. */
const TOKEN =
    /[ \t\r\n]+|(\/\/[^\n]*)|("""(?:\\[\s\S]|(?!""")[^\\])*"""|'''(?:\\[\s\S]|(?!''')[^\\])*''')|"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)'|(==|!=|<=|>=|&&|\|\||\w+|[\s\S])/g
const COMMENT = '//'

/** A source without its spacing, with each text the same however it is quoted. */
const tokensOf = (source: string) =>
    [...source.matchAll(TOKEN)].flatMap(([, comment, triple, double, single, other]) => {
        if (comment !== undefined) return [COMMENT]
        // No row writes three quotes, so such a text stays as it is.
        if (triple !== undefined) return [triple]

        const text = double ?? single

        if (text === undefined) return other === undefined ? [] : [other]

        const quoted = text.replace(/\\.|"/g, (found) =>
            found === '"' ? '\\"' : found === "\\'" ? "'" : found
        )

        return [`"${quoted}"`]
    })

const SHAPE: Refused = { refused: 'shape' }

/** `release.version.patch` as one name, where the node is names all the way down. */
function nameOf(node: Node): string | undefined {
    if (node.op === 'id') return node.args as string
    if (node.op !== '.') return undefined

    const [object, field] = node.args as [Node, string]
    const held = nameOf(object)

    return held === undefined ? undefined : `${held}.${field}`
}

/** The field a node reads, or why it is none. */
function fieldOf(node: Node): { field: RowField; kind: RowKind } | Refused {
    const name = nameOf(node)

    if (name === undefined) return SHAPE
    if (!Object.hasOwn(ROW_FIELDS, name)) return { refused: 'field', name }

    return { field: name as RowField, kind: ROW_FIELDS[name as RowField] }
}

/** The text, or whole number of zero or more, that a node writes out. */
function writtenOut(node: Node | undefined): string | number | null | undefined {
    if (node?.op !== 'value') return undefined
    if (node.args === null || typeof node.args === 'string') return node.args

    const number = typeof node.args === 'bigint' ? Number(node.args) : -1

    return Number.isSafeInteger(number) && number >= 0 ? number : undefined
}

const opOf = <Op extends string>(table: Record<Op, string>, written: string) =>
    (Object.keys(table) as Op[]).find((op) => table[op] === written)

type Comparison = keyof typeof SYMBOLS

const WRITTEN: Refused = { refused: 'written' }

/** Each operator with its sides changed over. */
const TURNED: Record<Comparison, Comparison> = {
    is: 'is',
    is_not: 'is_not',
    above: 'below',
    at_least: 'at_most',
    below: 'above',
    at_most: 'at_least'
}

function comparisonOf(op: Comparison, [left, right]: [Node, Node]): ConditionRow | Refused {
    const equality = op === 'is' || op === 'is_not'

    if (left.op === 'value') {
        if (right.op === 'value') return SHAPE

        // `0 == release.version.patch`: only written another way where a row could say it turned round.
        const turned = comparisonOf(TURNED[op], [right, left])

        return 'refused' in turned ? turned : WRITTEN
    }

    const read = fieldOf(left)

    if ('refused' in read) {
        // Rows do ask whether there is an environment, ahead of a row about it and never alone.
        const test = read.name === 'environment' && equality && right.op === 'value' && right.args === null

        return test ? WRITTEN : read
    }

    const { field, kind } = read

    // A row asks of a written value; a name no row can read is the thing to say of any other side.
    if (right.op !== 'value') {
        const other = fieldOf(right)

        return 'refused' in other ? other : SHAPE
    }

    if (kind === 'yesno') return equality && typeof right.args === 'boolean' ? WRITTEN : SHAPE

    const value = writtenOut(right)

    if (value === null) {
        if (!equality || !(kind === 'presence' || NULLABLE.has(field))) return SHAPE

        return { field, op: op === 'is' ? 'empty' : 'not_empty' } as ConditionRow
    }

    const fits =
        kind === 'number'
            ? typeof value === 'number'
            : kind !== 'presence' && equality && typeof value === 'string'

    return fits ? ({ field, op, value } as ConditionRow) : SHAPE
}

function rowOf(node: Node): ConditionRow | Refused {
    const comparison = opOf(SYMBOLS, node.op)

    if (comparison) return comparisonOf(comparison, node.args as [Node, Node])

    if (node.op === 'in') {
        const [left, right] = node.args as [Node, Node]
        const read = fieldOf(left)

        if ('refused' in read) return read
        if (read.kind !== 'text' && read.kind !== 'choice') return SHAPE

        const values = right.op === 'list' ? (right.args as Node[]).map(writtenOut) : []

        return values.length > 0 && values.every(isText)
            ? ({ field: read.field, op: 'one_of', value: values } as ConditionRow)
            : SHAPE
    }

    if (node.op === '!_' && (node.args as Node).op === 'in') {
        const row = rowOf(node.args as Node)

        if ('refused' in row) return row

        return row.op === 'one_of' ? { ...row, op: 'not_one_of' } : SHAPE
    }

    if (node.op === 'rcall') {
        const [method, receiver, args] = node.args as [string, Node, Node[]]
        const op = opOf(METHODS, method)

        if (!op) return SHAPE

        const read = fieldOf(receiver)

        if ('refused' in read) return read

        const value = writtenOut(args[0])

        return read.kind === 'text' && args.length === 1 && typeof value === 'string'
            ? ({ field: read.field, op, value } as ConditionRow)
            : SHAPE
    }

    const negated = node.op === '!_'
    const read = fieldOf(negated ? (node.args as Node) : node)

    if ('refused' in read) return read

    return read.kind === 'yesno' ? ({ field: read.field, op: negated ? 'no' : 'yes' } as ConditionRow) : SHAPE
}

const isJoin = ({ op }: Node) => op === '&&' || op === '||'

/** The sides of a chain of one operator. */
const sides = (node: Node, op: string): Node[] =>
    node.op === op ? (node.args as Node[]).flatMap((side) => sides(side, op)) : [node]

/** Whether `node` is the test that a row is written behind. */
function guards(node: Node, row: ConditionRow): boolean {
    const guard = guardOf(row)

    if (!guard || node.op !== '!=') return false

    const [left, right] = node.args as [Node, Node]

    return nameOf(left) === guard && right.op === 'value' && right.args === null
}

/** The rows among the sides of an `all`, where a test and the row behind it are one; bare ones unmarked. */
function rowsAmong(nodes: readonly Node[]): ConditionRow[] | Refused {
    const rows: ConditionRow[] = []

    for (let at = 0; at < nodes.length; at++) {
        const node = nodes[at] as Node
        const next = nodes[at + 1]

        if (isJoin(node)) return { refused: 'deeper' }

        const behind = next && !isJoin(next) ? rowOf(next) : undefined

        if (behind && !('refused' in behind) && guards(node, behind)) {
            rows.push(behind)
            at++
            continue
        }

        const row = rowOf(node)

        if ('refused' in row) return row

        rows.push(guardOf(row) ? { ...row, unguarded: true } : row)
    }

    return rows
}

function anyOf(root: Node): ReadRows {
    const items: ConditionRows['items'] = []

    for (const part of sides(root, '||')) {
        const rows = rowsAmong(sides(part, '&&'))

        if ('refused' in rows) return rows

        items.push(rows.length === 1 ? (rows[0] as ConditionRow) : { group: rows })
    }

    return { rows: { join: 'any', items } }
}

function allOf(root: Node): ReadRows {
    const items: ConditionRows['items'] = []
    const parts = sides(root, '&&')
    let from = 0

    // The rows between two groups are read together, for a test to meet its row.
    for (let at = 0; at <= parts.length; at++) {
        const part = parts[at]

        if (part && part.op !== '||') continue

        const rows = rowsAmong(parts.slice(from, at))

        if ('refused' in rows) return rows

        items.push(...rows)
        from = at + 1

        if (!part) continue

        const group: ConditionRow[] = []

        for (const side of sides(part, '||')) {
            const alternative = rowsAmong(sides(side, '&&'))

            if ('refused' in alternative) return alternative
            if (alternative.length > 1) return { refused: 'deeper' }

            group.push(...alternative)
        }

        items.push({ group })
    }

    return { rows: { join: 'all', items } }
}

/** Of the bare rows of what was read, marks as covered those that a row before them sees to. */
function withCovered({ join, items }: ConditionRows): ConditionRows {
    const marked = (row: ConditionRow, sure: ReadonlySet<string>): ConditionRow => {
        const { unguarded, ...plain } = row
        const guard = guardOf(row)

        return unguarded && guard && sure.has(guard) ? ({ ...plain, covered: true } as ConditionRow) : row
    }
    const chain = (rows: readonly ConditionRow[], of: ConditionRows['join'], before: ReadonlySet<string>) => {
        let sure = before

        return rows.map((row) => {
            const out = marked(row, sure)

            if (of === 'all') sure = including(sure, out)

            return out
        })
    }
    let sure = NOTHING

    return {
        join,
        items: items.map((item) => {
            if ('group' in item) return { group: chain(item.group, join === 'all' ? 'any' : 'all', sure) }

            const out = marked(item, sure)

            if (join === 'all') sure = including(sure, out)

            return out
        })
    }
}

/** What a part of a condition can come to, as bits. */
const YES = 1
const NO = 2
const FAILS = 4

/** What goes missing together: the numbers of a version, which a scheme of `none` has none of, and an environment. */
function subjectOf(field: RowField): string {
    if (field.startsWith('environment.')) return 'environment'

    return ROW_FIELDS[field] === 'number' ? 'version' : field
}

/** What a row can come to where the names in `missing` have no value. */
function rowComes(row: ConditionRow, missing: ReadonlySet<string>): number {
    const guard = guardOf(row)

    if (!missing.has(subjectOf(row.field))) return YES | NO
    if (guard) return row.covered || row.unguarded ? FAILS : NO

    return row.op === 'empty' || row.op === 'is_not' || row.op === 'not_one_of' ? YES : NO
}

/** CEL takes a failure for nothing where another side decides: a no in an `all`, a yes among alternatives. */
function comesTo(join: ConditionRows['join'], sides: readonly number[]): number {
    const [deciding, passing] = join === 'all' ? [NO, YES] : [YES, NO]
    const can = (bit: number) => sides.some((side) => side & bit)
    const all = (bits: number) => sides.every((side) => side & bits)

    return (
        (can(deciding) ? deciding : 0) |
        (all(passing) ? passing : 0) |
        (can(FAILS) && all(passing | FAILS) ? FAILS : 0)
    )
}

/**
 * Whether the condition can fail for want of a value. Each row is taken apart from the others, so rows that rule
 * each other out by their values are not seen to.
 */
function canFail({ join, items }: ConditionRows): boolean {
    const other = join === 'all' ? 'any' : 'all'
    const subjects = [...new Set([...NULLABLE].map(subjectOf)), 'environment']

    // Every choice of which of them have no value.
    return Array.from({ length: 2 ** subjects.length }, (_, chosen) => {
        const missing = new Set<string>(subjects.filter((_, at) => chosen & (1 << at)))

        return comesTo(
            join,
            items.map((item) =>
                'group' in item
                    ? comesTo(
                          other,
                          item.group.map((row) => rowComes(row, missing))
                      )
                    : rowComes(item, missing)
            )
        )
    }).some((outcome) => outcome & FAILS)
}

const unmarked = (items: ConditionRows['items']) =>
    items.flatMap((item) => ('group' in item ? item.group : [item])).some((row) => row.unguarded)

const opened = (tokens: readonly string[]) => tokens.filter((token) => token === '(').length

function parsed(source: string): Node | undefined {
    try {
        return parse(source).ast as Node
    } catch {
        return undefined
    }
}

/** The rows of a condition, or why it can only be changed as text. Nothing written yet has no row. */
export function readRows(source: string): ReadRows {
    const none: ReadRows = { rows: { join: 'all', items: [] } }

    if (BLANK.test(source)) return none
    if (source.length > SOURCE_CHARS) return { refused: 'long' }

    const root = parsed(source)

    if (!root) return { refused: 'mistake' }

    const tokens = tokensOf(source)

    if (tokens.includes(COMMENT)) return { refused: 'comment' }
    if (tokens.length === 1 && tokens[0] === 'true') return none

    const found = root.op === '||' ? anyOf(root) : allOf(root)

    if ('refused' in found) return found

    const read = { rows: withCovered(found.rows) }

    // Something else keeps a bare row from failing, such as a test behind it: a change to the rows could
    // take that away unseen, so this stays text.
    if (unmarked(read.rows.items) && !canFail(read.rows)) return { refused: 'written' }

    const text = textOf(read.rows)

    // With the spaces rows write, it can be longer than what was typed.
    if (text.length > SOURCE_CHARS) return { refused: 'long' }

    const again = tokensOf(text)

    if (tokens.length === again.length && tokens.every((token, at) => token === again[at])) return read

    return { refused: opened(tokens) > opened(again) ? 'brackets' : 'written' }
}
