// SPDX-License-Identifier: Apache-2.0
// The rows of a form and the condition they say. What the text cannot hold is the form's to keep: the join of
// fewer than two rows, groups of none or one, and rows not filled in yet.

/** As long as a condition may be (LIMITS.sourceChars of cel.ts, which this cannot load). */
export const SOURCE_CHARS = 2000

/** The names a row can read. Of the release facts, only those Grant records. */
export const ROW_FIELDS = {
    'release.version.major': 'number',
    'release.version.minor': 'number',
    'release.version.patch': 'number',
    'release.version.prerelease': 'presence',
    'release.commit.branch': 'text',
    'release.type': 'choice',
    'release.source': 'choice',
    'environment.id': 'choice',
    'environment.protected': 'yesno'
} as const satisfies Record<string, 'number' | 'text' | 'choice' | 'yesno' | 'presence'>

export type BuiltInField = keyof typeof ROW_FIELDS
export type RowKind = (typeof ROW_FIELDS)[BuiltInField]

/**
 * Where a condition is asked from: a rule or an action reads the release and the environment, a route the
 * event that carries them (07 §4.8), and its kind and status.
 */
export type RowScope = 'release' | 'event'

/** What only an event has: each is one of a few values. */
export const EVENT_FIELDS = { 'event.type': 'choice', 'event.status': 'choice' } as const

/** The status of the release in one environment, by the environment's id. */
export type DeploymentField = `release.deployments.${string}.status`

export type EventField =
    | keyof typeof EVENT_FIELDS
    | `event.${BuiltInField | `release.fields.${string}` | DeploymentField}`
export type RowField = BuiltInField | `release.fields.${string}` | DeploymentField | EventField

export const deploymentField = (environmentId: string): DeploymentField =>
    `release.deployments.${environmentId}.status`

const DEPLOYMENT = /^release\.deployments\.([a-z][a-z0-9-]{0,39})\.status$/

/** The environment a field asks of, where it is one of those. */
export const deploymentPlace = (field: string) => DEPLOYMENT.exec(plain(field))?.[1]

/** The name as a rule reads it: what stands for the same thing, whoever asks. */
export const plain = (field: string) =>
    field.startsWith('event.') && !Object.hasOwn(EVENT_FIELDS, field) ? field.slice('event.'.length) : field

/** The kinds a release field a project declares can have; never `presence`, which only a built-in has. */
export type DeclaredKind = 'number' | 'text' | 'choice'

/** The comparison kind of each release field the project declares. */
export type DeclaredFields = Readonly<Record<string, DeclaredKind>>

type Built<Kind extends RowKind> = {
    [Field in BuiltInField]: (typeof ROW_FIELDS)[Field] extends Kind ? Field : never
}[BuiltInField]

type Fields<Kind extends RowKind> =
    | Built<Kind>
    | `release.fields.${string}`
    | `event.${Built<Kind> | `release.fields.${string}`}`
    | ('choice' extends Kind
          ? keyof typeof EVENT_FIELDS | DeploymentField | `event.${DeploymentField}`
          : never)

const COMPARED = ['is', 'is_not', 'above', 'at_least', 'below', 'at_most'] as const
const MATCHED = ['is', 'is_not', 'starts_with', 'ends_with', 'contains'] as const
const LISTED = ['one_of', 'not_one_of'] as const
const BLANKS = ['empty', 'not_empty'] as const

const OPS = {
    number: COMPARED,
    text: [...MATCHED, ...LISTED],
    /** One of the values a project has, for a form to offer. */
    choice: ['is', 'is_not', ...LISTED],
    yesno: ['yes', 'no'],
    presence: BLANKS
} as const

export type RowOp = (typeof OPS)[RowKind][number]

/** A release may have no value here: a tag has no branch, and a version scheme of `none` no numbers. */
export const NULLABLE: ReadonlySet<string> = new Set<BuiltInField>([
    'release.version.major',
    'release.version.minor',
    'release.version.patch',
    'release.commit.branch'
])

/**
 * A number a project's field may hold, and be written as it was typed: finite, safe where whole, and never
 * with an exponent. `9007199254740993` and `0.0000001` are not.
 */
export const isDeclaredNumber = (value: unknown): value is number =>
    typeof value === 'number' &&
    Number.isFinite(value) &&
    (!Number.isInteger(value) || Number.isSafeInteger(value)) &&
    !/[eE]/.test(String(value))

/** The kind of a field: one Grant records, or one the project declares, by its own key only. */
export const rowKind = (field: string, declared: DeclaredFields = {}): RowKind | undefined => {
    if (Object.hasOwn(EVENT_FIELDS, field)) return 'choice'
    if (Object.hasOwn(ROW_FIELDS, plain(field))) return ROW_FIELDS[plain(field) as BuiltInField]
    if (deploymentPlace(field) !== undefined) return 'choice'

    return Object.hasOwn(declared, field) ? declared[field] : undefined
}

/** What a row can ask of a field. */
export const rowOps = (field: string, declared: DeclaredFields = {}): readonly RowOp[] => {
    const kind = rowKind(field, declared)

    if (!kind) return []
    if (Object.hasOwn(declared, field)) return OPS[kind]

    return nullable(field) ? [...OPS[kind], ...BLANKS] : OPS[kind]
}

/** Whether a row may ask if there is anything to read: null where the release has not been, too. */
export const nullable = (field: string) => NULLABLE.has(plain(field)) || deploymentPlace(field) !== undefined

export type ConditionRow = {
    /**
     * Written without its own test that there is something to read, because a row before it in the same
     * `all` sees to that. The test is written after all once no row does.
     */
    covered?: true
    /**
     * Written without any such test, by hand: where there is nothing to read the condition fails, and does
     * not merely say no. Taking the mark away writes the test.
     */
    unguarded?: true
} & (
    | { field: Fields<'number'>; op: (typeof COMPARED)[number]; value: number }
    | { field: Fields<'text'>; op: (typeof MATCHED)[number]; value: string }
    | { field: Fields<'choice'>; op: 'is' | 'is_not'; value: string }
    | { field: Fields<'text' | 'choice'>; op: (typeof LISTED)[number]; value: string[] }
    | {
          field: Fields<'number' | 'text' | 'presence'> | DeploymentField | `event.${DeploymentField}`
          op: (typeof BLANKS)[number]
          value?: never
      }
    | { field: Fields<'yesno'>; op: 'yes' | 'no'; value?: never }
)

/** Rows that must all hold, or any of them; a group among them is joined the other way. */
export interface ConditionRows {
    join: 'all' | 'any'
    items: (ConditionRow | { group: ConditionRow[] })[]
}

export type WrittenRows = { source: string } | { refused: 'long' }

export const SYMBOLS = {
    is: '==',
    is_not: '!=',
    above: '>',
    at_least: '>=',
    below: '<',
    at_most: '<='
} as const
export const METHODS = { starts_with: 'startsWith', ends_with: 'endsWith', contains: 'contains' } as const
const JOINS = { all: ' && ', any: ' || ' } as const

/** Operators that fail on a null, where the others answer. */
const FAILING: ReadonlySet<RowOp> = new Set([
    'above',
    'at_least',
    'below',
    'at_most',
    'starts_with',
    'ends_with',
    'contains'
])

/** What has to be there before a row can be asked, so that it says no where that is missing. */
export function guardOf({ field, op }: ConditionRow, declared: DeclaredFields = {}): string | undefined {
    // An action without an environment has no `environment` to read at all, and no event of a release has.
    if (field.startsWith('environment.')) return 'environment'
    if (field.startsWith('event.environment.')) return 'event.environment'
    if (Object.hasOwn(declared, field)) return field

    return NULLABLE.has(plain(field)) && FAILING.has(op) ? field : undefined
}

export const isText = (value: unknown) => typeof value === 'string'
const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0

/** Throws where a row is not one `readRows` could give: the form keeps a row until it is filled in. */
function check({ field, op, value }: ConditionRow, declared: DeclaredFields = {}): void {
    const kind = rowKind(field, declared)
    const asked: string = op
    const fits =
        kind !== undefined &&
        rowOps(field, declared).includes(op) &&
        (['empty', 'not_empty', 'yes', 'no'].includes(asked)
            ? value === undefined
            : asked === 'one_of' || asked === 'not_one_of'
              ? Array.isArray(value) && value.length > 0 && value.every(isText)
              : kind === 'number'
                ? Object.hasOwn(declared, field)
                    ? isDeclaredNumber(value)
                    : isCount(value)
                : isText(value))

    if (!fits) throw new Error(`A row cannot ask "${op}" of ${field} with ${JSON.stringify(value)}`)
}

// JSON's escapes are all escapes of CEL, so no text can end its quotes early. Half of a pair, as of a cut
// emoji, is the one thing CEL refuses.
const literal = (value: string | number) =>
    typeof value === 'number' ? String(value) : JSON.stringify(value.replace(/\p{Surrogate}/gu, '\uFFFD'))

const listed = (values: readonly string[]) => `[${values.map(literal).join(', ')}]`

/** What CEL reads as a word of its own, and not as a name after a dot. */
const RESERVED = new Set(
    'as break const continue else false for function if import in let loop namespace null package return true var void while'.split(
        ' '
    )
)

/** A field as CEL reads it: an environment whose id is no name of it is asked for in brackets. */
function named(field: string) {
    const place = deploymentPlace(field)

    if (place === undefined || (/^[a-z][a-z0-9]*$/.test(place) && !RESERVED.has(place))) return field

    return field.replace(`.${place}.`, `[${literal(place)}].`)
}

function asked(row: ConditionRow): string {
    const { op, value } = row
    const field = named(row.field)

    switch (op) {
        case 'yes':
            return field
        case 'no':
            return `!${field}`
        case 'empty':
            return `${field} == null`
        case 'not_empty':
            return `${field} != null`
        case 'one_of':
            return `${field} in ${listed(value)}`
        case 'not_one_of':
            return `!(${field} in ${listed(value)})`
        case 'starts_with':
        case 'ends_with':
        case 'contains':
            return `${field}.${METHODS[op]}(${literal(value)})`
        default:
            return `${field} ${SYMBOLS[op]} ${literal(value)}`
    }
}

export const NOTHING: ReadonlySet<string> = new Set()

/** What a row, written with whatever test it needs, is false without: what it makes sure of for later ones. */
function madeSure(row: ConditionRow, declared: DeclaredFields = {}): string | undefined {
    const { field, op } = row
    const guard = guardOf(row, declared)

    // A covered row is behind the test of an earlier one, or has just had its own written.
    if (guard) return row.unguarded ? undefined : guard

    return NULLABLE.has(plain(field)) && (op === 'is' || op === 'one_of' || op === 'not_empty')
        ? field
        : undefined
}

export const including = (sure: ReadonlySet<string>, row: ConditionRow, declared: DeclaredFields = {}) => {
    const more = madeSure(row, declared)

    return more ? new Set([...sure, more]) : sure
}

/**
 * A row as it stands among `count` of them, after what is `sure` there: one with its test is bracketed among
 * alternatives.
 */
function amid(
    row: ConditionRow,
    join: ConditionRows['join'],
    count: number,
    sure: ReadonlySet<string>,
    declared: DeclaredFields = {}
) {
    check(row, declared)

    const guard = guardOf(row, declared)

    if (!guard || row.unguarded || (row.covered && sure.has(guard))) return asked(row)

    const before = Object.hasOwn(declared, guard) ? `has(${guard})` : `${guard} != null`
    const both = `${before} && ${asked(row)}`

    return join === 'any' && count > 1 ? `(${both})` : both
}

function joined(
    rows: readonly ConditionRow[],
    join: ConditionRows['join'],
    sure: ReadonlySet<string>,
    declared: DeclaredFields = {}
) {
    let known = sure

    return rows
        .map((row) => {
            const text = amid(row, join, rows.length, known, declared)

            if (join === 'all') known = including(known, row, declared)

            return text
        })
        .join(JOINS[join])
}

/** A group of none or one is no group in the text. */
const held = (items: ConditionRows['items']) =>
    items.flatMap((item) => ('group' in item && item.group.length < 2 ? item.group : [item]))

export function textOf({ join, items }: ConditionRows, declared: DeclaredFields = {}): string {
    const parts = held(items)
    const other = join === 'all' ? 'any' : 'all'
    const [only] = parts
    let sure = NOTHING

    if (!only) return 'true'
    if (parts.length === 1 && 'group' in only) return joined(only.group, other, sure, declared)

    return parts
        .map((item) => {
            if ('group' in item) return `(${joined(item.group, other, sure, declared)})`

            const text = amid(item, join, parts.length, sure, declared)

            if (join === 'all') sure = including(sure, item, declared)

            return text
        })
        .join(JOINS[join])
}

/** The condition the rows say. No row at all is `true`: every release. */
export function writeRows(rows: ConditionRows, declared: DeclaredFields = {}): WrittenRows {
    const source = textOf(rows, declared)

    return source.length > SOURCE_CHARS ? { refused: 'long' } : { source }
}
