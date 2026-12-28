// SPDX-License-Identifier: Apache-2.0
// A rule of a configuration said in words. The words for what a row asks and what a rule does are the same
// wherever a rule is shown.

import type { ReleaseSourceKind } from '@grantgate/config-model'
import type { BuiltInField } from '@grantgate/expression/rows'
import {
    type ConditionRow,
    type ConditionRows,
    type RowField,
    type RowOp,
    readRows
} from '@grantgate/expression/rows'
import { isItemList, member } from './draft-document.ts'
import { declaredFieldsOf, releaseFieldLabel, releaseFieldsOf } from './release-fields.ts'

export const FIELD_WORDS: Record<BuiltInField, string> = {
    'release.version.major': 'major',
    'release.version.minor': 'minor',
    'release.version.patch': 'patch',
    'release.version.prerelease': 'the prerelease',
    'release.commit.branch': 'the branch',
    'release.type': 'the release type',
    'release.source': 'the source',
    'environment.id': 'the environment',
    'environment.protected': 'the environment'
}

export const OP_WORDS: Record<RowOp, string> = {
    is: 'is',
    is_not: 'is not',
    above: 'is above',
    at_least: 'is at least',
    below: 'is below',
    at_most: 'is at most',
    one_of: 'is one of',
    not_one_of: 'is not one of',
    starts_with: 'starts with',
    ends_with: 'ends with',
    contains: 'contains',
    empty: 'is empty',
    not_empty: 'is not empty',
    yes: 'is protected',
    no: 'is not protected'
}

/** Where a release can have come from, as a condition names it. */
export const SOURCE_WORDS: Record<ReleaseSourceKind, string> = {
    api: 'the API',
    scm_tag: 'a tag',
    scm_release: 'a published release',
    ci_run: 'a CI run',
    manual: 'a person'
}

/** What a rule can do to an action, in the order a configuration lists them. */
export const OUTCOMES = [
    ['recommend', 'recommend'],
    ['warn', 'warn on'],
    ['disable', 'hold back'],
    ['hide', 'hide'],
    ['requireApproval', 'require approval for']
] as const

export const rulesOf = (document: unknown): Record<string, unknown>[] => {
    const rules = member(document, 'rules')

    return isItemList(rules) ? rules : []
}

export const ruleName = (rule: unknown) =>
    String(member(rule, 'name') || member(rule, 'id') || 'Without a name')

/** `a`, `a and b`, `a, b and c`. */
const listed = (words: readonly string[], last = 'and') =>
    words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} ${last} ${words.at(-1)}`

/** What the document calls each of its items, by id; the id itself where it has no such item. */
function namesOf(document: unknown, list: string, label: 'name' | 'label') {
    const items = member(document, list)
    const names = new Map(
        (isItemList(items) ? items : []).map((item) => [member(item, 'id'), member(item, label)])
    )

    return (id: string) => String(names.get(id) || id)
}

function rowWords(document: unknown, { field, op, value }: ConditionRow): string {
    const named =
        field === 'release.type'
            ? namesOf(document, 'releaseTypes', 'name')
            : field === 'environment.id'
              ? namesOf(document, 'environments', 'name')
              : field === 'release.source'
                ? (kind: string) => String(member(SOURCE_WORDS, kind) ?? `“${kind}”`)
                : undefined
    const said = (each: number | string) =>
        typeof each === 'number' ? String(each) : (named?.(each) ?? `“${each}”`)
    const values = value === undefined ? [] : [value].flat().map(said)
    // Several values are set apart: their `or` would else run into the one that joins the rows.
    const all = values.length > 1 ? `(${listed(values, 'or')})` : values.join('')

    const projectLabel = field.startsWith('release.fields.')
        ? releaseFieldLabel(releaseFieldsOf(document), field)
        : undefined
    const fieldLabel =
        projectLabel === undefined
            ? (FIELD_WORDS[field as BuiltInField] ?? field)
            : Object.values(FIELD_WORDS).includes(projectLabel) || projectLabel === 'tag'
              ? `${projectLabel} (release field)`
              : projectLabel

    return [fieldLabel, OP_WORDS[op], all].filter(Boolean).join(' ')
}

function rowsWords(document: unknown, { join, items }: ConditionRows): string {
    const between = join === 'all' ? ' and ' : ' or '
    const other = join === 'all' ? ' or ' : ' and '

    return items
        .map((item) =>
            'group' in item
                ? `(${item.group.map((row) => rowWords(document, row)).join(other)})`
                : rowWords(document, item)
        )
        .join(between)
}

const isObjectOrAbsent = (value: unknown) =>
    value === undefined || (typeof value === 'object' && value !== null && !Array.isArray(value))

export const isTextsOrAbsent = (value: unknown) =>
    value === undefined || (Array.isArray(value) && value.every((each) => typeof each === 'string'))

/** `on Mobile releases in Production`; nothing for a rule that applies everywhere. */
function scopeWords(document: unknown, appliesTo: unknown): string {
    const chosen = (list: string) => {
        const names = namesOf(document, list, 'name')

        return [member(appliesTo, list) ?? []].flat().map((id) => names(String(id)))
    }
    const [types, places] = [chosen('releaseTypes'), chosen('environments')]

    return [
        types.length && `on ${listed(types, 'and')} releases`,
        places.length && `in ${listed(places, 'and')}`
    ]
        .filter(Boolean)
        .join(' ')
}

/** What of a rule is written as something no sentence can be made of, as the JSON page may leave it. */
function unreadable(rule: unknown): string | undefined {
    const [when, appliesTo, then] = ['when', 'appliesTo', 'then'].map((name) => member(rule, name))

    if (when !== undefined && typeof when !== 'string') return 'Its condition'

    const scoped =
        isObjectOrAbsent(appliesTo) &&
        isTextsOrAbsent(member(appliesTo, 'releaseTypes')) &&
        isTextsOrAbsent(member(appliesTo, 'environments'))

    if (!scoped) return 'Where it applies'

    const done =
        isObjectOrAbsent(then) &&
        OUTCOMES.every(([outcome]) => {
            const ids = member(then, outcome)

            return outcome === 'recommend'
                ? ids === undefined || typeof ids === 'string'
                : isTextsOrAbsent(ids)
        })

    return done ? undefined : 'What it does'
}

/**
 * A piece of a sentence: words, the name of an action, which may hold an `and` of its own and so is told
 * apart, or a condition as written.
 */
export type Part = string | { name: string } | { code: string }

/** `a`, `a and b`, `a, b and c`, of pieces that are each some parts. */
const chained = (pieces: readonly Part[][]): Part[] =>
    pieces.flatMap((piece, at) => [
        ...(at === 0 ? [] : [at === pieces.length - 1 ? ' and ' : ', ']),
        ...piece
    ])

function outcomeParts(document: unknown, then: unknown): Part[] {
    const actions = namesOf(document, 'actions', 'label')
    const clauses = OUTCOMES.flatMap(([outcome, words]) => {
        const ids = [member(then, outcome) ?? []].flat().filter((id) => typeof id === 'string' && id)
        const names = ids.map((id): Part[] => [{ name: actions(id as string) }])

        return ids.length ? [[`${words} `, ...chained(names)]] : []
    })

    return clauses.length ? chained(clauses) : ['do nothing yet']
}

const capital = (words: string) => words.charAt(0).toUpperCase() + words.slice(1)

const conditionOf = (rule: unknown) => String(member(rule, 'when') ?? '')

/** The rule as one sentence: where it applies, when, and what it does. */
export function ruleSentence(document: unknown, rule: unknown): Part[] {
    const broken = unreadable(rule)

    if (broken) return [`${broken} cannot be read. Correct it in the JSON of the configuration.`]

    const when = conditionOf(rule)
    const scope = scopeWords(document, member(rule, 'appliesTo'))
    const does = [...outcomeParts(document, member(rule, 'then')), '.']
    // Where it applies comes first, for no part of the condition to seem to be all that it holds for.
    const first = scope && `${capital(scope)}, `
    const lead = (words: string) => (first ? `${first}${words}` : capital(words))

    if (!when.trim()) return [`${lead('with no condition yet')}, `, ...does]

    const read = readRows(when, declaredFieldsOf(document))

    if (!('rows' in read)) return [lead('when '), { code: when }, ', ', ...does]

    const condition = rowsWords(document, read.rows)

    if (condition) return [`${lead(`when ${condition}`)}, `, ...does]

    const every = scope.startsWith('on ') ? capital(scope) : `On every release${scope && ` ${scope}`}`

    return [`${every}, `, ...does]
}

/** What is missing where a row has nothing to read, by the start of its name. */
export const subjectOf = (field: RowField) =>
    field.startsWith('release.version')
        ? 'version'
        : field === 'release.commit.branch'
          ? 'branch'
          : 'environment'

/**
 * A second line for a rule that holds something back and has a row written without its test: where there is
 * nothing to read, the condition fails, and everything but a recommendation applies then all the same.
 */
export function failingNote(rule: unknown, document: unknown): string | undefined {
    const then = member(rule, 'then')
    const holds = OUTCOMES.some(
        ([outcome]) => outcome !== 'recommend' && [member(then, outcome) ?? []].flat().length > 0
    )

    if (!holds || unreadable(rule)) return

    const read = readRows(conditionOf(rule), declaredFieldsOf(document))

    if (!('rows' in read)) return

    const rows = read.rows.items.flatMap((item) => ('group' in item ? item.group : [item]))
    const missing = [
        ...new Set(
            rows
                .filter((row) => row.unguarded)
                .map((row) =>
                    row.field.startsWith('release.fields.')
                        ? releaseFieldLabel(releaseFieldsOf(document), row.field)
                        : subjectOf(row.field)
                )
        )
    ]

    if (missing.length === 0) return

    // What cannot be judged is not hidden: the button is shown, and held back (07 D-07.4).
    const hidden = [member(then, 'hide') ?? []].flat().length > 0

    return `Also where there is no ${listed(missing, 'or')}: the condition cannot be judged there.${hidden ? ' What it hides is shown there, and held back.' : ''}`
}
