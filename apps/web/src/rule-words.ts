// SPDX-License-Identifier: Apache-2.0
// A rule of a configuration said in words. The code picks a shape and a key; both languages come from the
// message files, so a wording change is made once.

import {
    CARD_EVENTS,
    type CardEvent,
    RELEASE_STATUSES,
    type ReleaseSourceKind,
    RUN_STATUSES,
    type RunStatus
} from '@grantgate/config-model'
import type { BuiltInField } from '@grantgate/expression/rows'
import {
    type ConditionRow,
    type ConditionRows,
    deploymentPlace,
    plain,
    type RowField,
    type RowOp,
    readRows
} from '@grantgate/expression/rows'
import type { TFunction } from 'i18next'
import { isItemList, member } from './draft-document.ts'
import { termsWord } from './error-text.ts'
import type { ErrorTerms } from './error-words.ts'
import { i18n } from './i18n.ts'
import { declaredFieldsOf, releaseFieldLabel, releaseFieldsOf } from './release-fields.ts'
import { releaseStatusWord, runStatusWord } from './status.tsx'

/** The key of each built-in field's word. */
export const FIELD_WORDS = {
    'release.version.major': 'rules.field.major',
    'release.version.minor': 'rules.field.minor',
    'release.version.patch': 'rules.field.patch',
    'release.version.prerelease': 'rules.field.prerelease',
    'release.commit.branch': 'rules.field.branch',
    'release.type': 'rules.field.releaseType',
    'release.source': 'rules.field.source',
    'environment.id': 'rules.field.environment',
    'environment.protected': 'rules.field.environment'
} as const satisfies Record<BuiltInField, string>

/** The key of each comparison's word. */
export const OP_WORDS = {
    is: 'rules.op.is',
    is_not: 'rules.op.isNot',
    above: 'rules.op.above',
    at_least: 'rules.op.atLeast',
    below: 'rules.op.below',
    at_most: 'rules.op.atMost',
    one_of: 'rules.op.oneOf',
    not_one_of: 'rules.op.notOneOf',
    starts_with: 'rules.op.startsWith',
    ends_with: 'rules.op.endsWith',
    contains: 'rules.op.contains',
    empty: 'rules.op.empty',
    not_empty: 'rules.op.notEmpty',
    yes: 'rules.op.yes',
    no: 'rules.op.no'
} as const satisfies Record<RowOp, string>

/** The key of where a release can have come from. */
export const SOURCE_WORDS = {
    api: 'rules.source.api',
    scm_tag: 'rules.source.tag',
    scm_release: 'rules.source.release',
    ci_run: 'rules.source.ciRun',
    manual: 'rules.source.manual'
} as const satisfies Record<ReleaseSourceKind, string>

/** What a rule can do to an action, in the order a configuration lists them, and the key of its word. */
export const OUTCOMES = [
    ['recommend', 'rules.outcome.recommend'],
    ['warn', 'rules.outcome.warn'],
    ['disable', 'rules.outcome.disable'],
    ['hide', 'rules.outcome.hide'],
    ['requireApproval', 'rules.outcome.approval']
] as const

const words = (t?: TFunction<'build'>) => t ?? i18n.getFixedT(null, 'build')

/** A built-in field's word. */
export const fieldWord = (field: string, t?: TFunction<'build'>) =>
    words(t)(Object.hasOwn(FIELD_WORDS, field) ? FIELD_WORDS[field as BuiltInField] : 'rules.field.unknown', {
        field
    })

/** A comparison's word. */
export const opWord = (op: RowOp, t?: TFunction<'build'>) => words(t)(OP_WORDS[op])

/** Where a release came from: a condition can name any text, `constructor` too. */
export const sourceWord = (source: string, t?: TFunction<'build'>) =>
    words(t)(
        Object.hasOwn(SOURCE_WORDS, source)
            ? SOURCE_WORDS[source as ReleaseSourceKind]
            : 'rules.source.unknown',
        { source }
    )

/** What a rule does to an action. */
export const outcomeWord = (outcome: string, t?: TFunction<'build'>) => {
    const found = OUTCOMES.find(([id]) => id === outcome)

    return found ? words(t)(found[1]) : outcome
}

/** Why the last check gave no answer, in the words of the page. */
export function unsaidWords(
    unsaid: {
        kind: string
        detail?: string | undefined
        terms?: ErrorTerms | undefined
    },
    t?: TFunction<'build'>
): string {
    const key =
        unsaid.kind === 'paused'
            ? 'rules.unsaid.paused'
            : unsaid.kind === 'rulesFailed'
              ? 'rules.unsaid.rulesFailed'
              : unsaid.kind === 'checkFailed'
                ? 'rules.unsaid.checkFailed'
                : unsaid.kind === 'configUnreadable'
                  ? 'rules.unsaid.configUnreadable'
                  : 'rules.unsaid.configOther'

    const detail = unsaid.terms ? termsWord(unsaid.terms) : unsaid.detail

    return words(t)(key, { detail: detail ? ` ${detail}` : '' })
}

export const rulesOf = (document: unknown): Record<string, unknown>[] => {
    const rules = member(document, 'rules')

    return isItemList(rules) ? rules : []
}

export const ruleName = (rule: unknown, t?: TFunction<'build'>) =>
    String(member(rule, 'name') || member(rule, 'id') || words(t)('rules.withoutName'))

/** `a`, `a and b`, `a, b and c`, with the list's separators from the message files. */
const listed = (items: readonly string[], last: 'and' | 'or', t?: TFunction<'build'>) => {
    const say = words(t)

    return items.length < 2
        ? items.join('')
        : `${items.slice(0, -1).join(say('list.comma'))}${say(last === 'and' ? 'list.and' : 'list.or')}${items.at(-1)}`
}

/** What the document calls each of its items, by id; the id itself where it has no such item. */
function namesOf(document: unknown, list: string, label: 'name' | 'label') {
    const items = member(document, list)
    const names = new Map(
        (isItemList(items) ? items : []).map((item) => [member(item, 'id'), member(item, label)])
    )

    return (id: string) => String(names.get(id) || id)
}

/** The key of each comparison's sentence shape. */
const ROW_KEYS = {
    is: 'rules.row.is',
    is_not: 'rules.row.isNot',
    above: 'rules.row.above',
    at_least: 'rules.row.atLeast',
    below: 'rules.row.below',
    at_most: 'rules.row.atMost',
    one_of: 'rules.row.oneOf',
    not_one_of: 'rules.row.notOneOf',
    starts_with: 'rules.row.startsWith',
    ends_with: 'rules.row.endsWith',
    contains: 'rules.row.contains',
    empty: 'rules.row.empty',
    not_empty: 'rules.row.notEmpty',
    yes: 'rules.row.yes',
    no: 'rules.row.no'
} as const satisfies Record<RowOp, string>

/** The key of each event's word, as a route's condition names it. */
export const EVENT_WORDS = {
    'release.ready': 'routes.events.releaseReady',
    'release.failed': 'routes.events.releaseFailed',
    'run.awaiting_approval': 'routes.events.runWaiting',
    'run.started': 'routes.events.runStarted',
    'run.finished': 'routes.events.runFinished',
    'environment.frozen': 'routes.events.frozen'
} as const satisfies Record<CardEvent, string>

/** An event's name in words, or as it is written where it is none. */
export const eventWord = (event: string, t?: TFunction<'build'>) => {
    const known = CARD_EVENTS.find((each) => each === event)

    return known ? words(t)(EVENT_WORDS[known]) : `“${event}”`
}

/** What `release.deployments.<environment>.status` can hold: of a run that was, or may have been, sent. */
export const DEPLOYMENT_STATUSES: readonly RunStatus[] = [
    'succeeded',
    'failed',
    'running',
    'queued',
    'timed_out',
    'cancelled',
    'dispatch_failed'
]

/** A status an event can have: of its run, else of its release. */
export function statusWord(status: string) {
    const run = RUN_STATUSES.find((each) => each === status)
    if (run) return runStatusWord(run)
    const release = RELEASE_STATUSES.find((each) => each === status)

    return release ? releaseStatusWord(release) : `“${status}”`
}

/** A condition row: its field, comparison and value, as one sentence. */
function rowWords(document: unknown, { field, op, value }: ConditionRow, t?: TFunction<'build'>): string {
    const say = words(t)
    // A route asks of the same things under `event`.
    const base = plain(field)
    const negated = op === 'is_not' || op === 'not_one_of'
    const place = deploymentPlace(base)
    const placeName = place === undefined ? undefined : namesOf(document, 'environments', 'name')(place)
    const named = placeName
        ? statusWord
        : base === 'release.type'
          ? namesOf(document, 'releaseTypes', 'name')
          : base === 'environment.id'
            ? namesOf(document, 'environments', 'name')
            : base === 'release.source'
              ? (kind: string) => sourceWord(kind, t)
              : field === 'event.type'
                ? (event: string) => {
                      const word = eventWord(event, t)

                      // What it is not is quoted: "the event is not “a run finished”".
                      return negated && !word.startsWith('“') ? `“${word}”` : word
                  }
                : field === 'event.status'
                  ? statusWord
                  : undefined
    const said = (each: number | string) =>
        typeof each === 'number' ? String(each) : (named?.(each) ?? `“${each}”`)
    const values = value === undefined ? [] : [value].flat().map(said)
    // Several values are set apart: their `or` would else run into the one that joins the rows.
    const all = values.length > 1 ? `(${listed(values, 'or', t)})` : values.join('')
    // Which event it is makes a sentence of its own: "When a run finished".
    if (field === 'event.type' && !negated) return all

    const projectLabel = base.startsWith('release.fields.')
        ? releaseFieldLabel(releaseFieldsOf(document), base)
        : undefined
    const builtIn = Object.values(FIELD_WORDS).some((key) => say(key) === projectLabel)
    const fieldLabel =
        field === 'event.type'
            ? say('routes.field.event')
            : field === 'event.status'
              ? say('routes.field.status')
              : placeName !== undefined
                ? say('rules.field.deployment', { place: placeName })
                : projectLabel === undefined
                  ? fieldWord(base, t)
                  : builtIn || projectLabel === 'tag'
                    ? say('rules.scope.releaseField', { label: projectLabel })
                    : projectLabel

    return say(ROW_KEYS[op], { field: fieldLabel, value: all })
}

export function rowsWords(document: unknown, { join, items }: ConditionRows, t?: TFunction<'build'>): string {
    const say = words(t)
    const between = say(join === 'all' ? 'rules.clauses.and' : 'rules.clauses.or')
    const other = say(join === 'all' ? 'rules.clauses.or' : 'rules.clauses.and')

    return items
        .map((item) =>
            'group' in item
                ? `(${item.group.map((row) => rowWords(document, row, t)).join(other)})`
                : rowWords(document, item, t)
        )
        .join(between)
}

const isObjectOrAbsent = (value: unknown) =>
    value === undefined || (typeof value === 'object' && value !== null && !Array.isArray(value))

export const isTextsOrAbsent = (value: unknown) =>
    value === undefined || (Array.isArray(value) && value.every((each) => typeof each === 'string'))

/** Where a rule applies: its words, whether it names kinds as well, and its places. */
function scopeOf(document: unknown, appliesTo: unknown, t?: TFunction<'build'>) {
    const say = words(t)
    const chosen = (list: string) => {
        const names = namesOf(document, list, 'name')

        return [member(appliesTo, list) ?? []].flat().map((id) => names(String(id)))
    }
    const [types, places] = [chosen('releaseTypes'), chosen('environments')]
    const typed = listed(types, 'and', t)
    const placed = listed(places, 'and', t)

    return {
        types: types.length > 0,
        places: placed,
        words:
            types.length && places.length
                ? say('rules.scope.typesPlaces', { types: typed, places: placed })
                : types.length
                  ? say('rules.scope.types', { types: typed })
                  : places.length
                    ? say('rules.scope.inPlaces', { places: placed })
                    : ''
    }
}

/** What of a rule is written as something no sentence can be made of, as the JSON page may leave it. */
function unreadable(rule: unknown, t?: TFunction<'build'>): string | undefined {
    const say = words(t)
    const [when, appliesTo, then] = ['when', 'appliesTo', 'then'].map((name) => member(rule, name))

    if (when !== undefined && typeof when !== 'string') return say('rules.what.condition')

    const scoped =
        isObjectOrAbsent(appliesTo) &&
        isTextsOrAbsent(member(appliesTo, 'releaseTypes')) &&
        isTextsOrAbsent(member(appliesTo, 'environments'))

    if (!scoped) return say('rules.what.scope')

    const done =
        isObjectOrAbsent(then) &&
        OUTCOMES.every(([outcome]) => {
            const ids = member(then, outcome)

            return outcome === 'recommend'
                ? ids === undefined || typeof ids === 'string'
                : isTextsOrAbsent(ids)
        })

    return done ? undefined : say('rules.what.then')
}

/**
 * A piece of a sentence: words, the name of an action, which may hold an `and` of its own and so is told
 * apart, or a condition as written.
 */
export type Part = string | { name: string } | { code: string }

/** The pieces of some clauses, joined by the sentence's comma and last conjunction. */
const chained = (pieces: readonly Part[][], t?: TFunction<'build'>): Part[] => {
    const say = words(t)

    return pieces.flatMap((piece, at) => [
        ...(at === 0 ? [] : [say(at === pieces.length - 1 ? 'rules.clauses.and' : 'rules.clauses.comma')]),
        ...piece
    ])
}

function outcomeParts(document: unknown, then: unknown, t?: TFunction<'build'>): Part[] {
    const say = words(t)
    const actions = namesOf(document, 'actions', 'label')
    const clauses = OUTCOMES.flatMap(([outcome, key]) => {
        const ids = [member(then, outcome) ?? []].flat().filter((id) => typeof id === 'string' && id)
        const names = ids.map((id): Part[] => [{ name: actions(id as string) }])

        return ids.length ? [[`${say(key)} `, ...chained(names, t)]] : []
    })

    return clauses.length ? chained(clauses, t) : [say('rules.outcome.nothing')]
}

const conditionOf = (rule: unknown) => String(member(rule, 'when') ?? '')

type SentenceKey =
    | 'rules.sentence.whenDoes'
    | 'rules.sentence.everyPlacesDoes'
    | 'rules.sentence.scopeWhenDoes'
    | 'rules.sentence.scopeDoes'
    | 'rules.sentence.everyDoes'
    | 'rules.sentence.noConditionDoes'
    | 'rules.sentence.scopeNoConditionDoes'

const CONDITION_MARK = ''
const OUTCOMES_MARK = ''

/** A sentence shape from the message files, with a written condition and its outcomes as parts. */
function sentenceParts(
    key: SentenceKey,
    {
        scope,
        condition,
        places,
        code = false,
        outcomes
    }: {
        scope?: string
        condition?: string
        places?: string
        code?: boolean
        outcomes: Part[]
    },
    t?: TFunction<'build'>
): Part[] {
    const text = words(t)(key, {
        ...(scope === undefined ? {} : { scope }),
        ...(places === undefined ? {} : { places }),
        ...(condition === undefined ? {} : { condition: code ? CONDITION_MARK : condition }),
        outcomes: OUTCOMES_MARK
    })
    const parts: Part[] = []

    for (const piece of text.split(new RegExp(`(${CONDITION_MARK}|${OUTCOMES_MARK})`))) {
        if (piece === CONDITION_MARK) parts.push({ code: condition ?? '' })
        else if (piece === OUTCOMES_MARK) parts.push(...outcomes)
        else if (piece) parts.push(piece)
    }

    return parts
}

/** The rule as one sentence: where it applies, when, and what it does. */
export function ruleSentence(document: unknown, rule: unknown, t?: TFunction<'build'>): Part[] {
    const say = words(t)
    const broken = unreadable(rule, t)

    if (broken) return [say('rules.broken', { what: broken })]

    const when = conditionOf(rule)
    const scope = scopeOf(document, member(rule, 'appliesTo'), t)
    const outcomes = outcomeParts(document, member(rule, 'then'), t)

    if (!when.trim()) {
        return sentenceParts(
            scope.words ? 'rules.sentence.scopeNoConditionDoes' : 'rules.sentence.noConditionDoes',
            { ...(scope.words && { scope: scope.words }), outcomes },
            t
        )
    }

    const read = readRows(when, declaredFieldsOf(document))
    const condition = 'rows' in read ? rowsWords(document, read.rows, t) : ''

    if (!condition) {
        const code = !('rows' in read)
        const key: SentenceKey = code
            ? scope.words
                ? 'rules.sentence.scopeWhenDoes'
                : 'rules.sentence.whenDoes'
            : scope.types
              ? 'rules.sentence.scopeDoes'
              : scope.places
                ? 'rules.sentence.everyPlacesDoes'
                : 'rules.sentence.everyDoes'

        return sentenceParts(
            key,
            {
                ...(key === 'rules.sentence.everyPlacesDoes'
                    ? { places: scope.places }
                    : scope.words
                      ? { scope: scope.words }
                      : {}),
                ...(code ? { condition: when, code: true } : {}),
                outcomes
            },
            t
        )
    }

    return sentenceParts(
        scope.words ? 'rules.sentence.scopeWhenDoes' : 'rules.sentence.whenDoes',
        { ...(scope.words && { scope: scope.words }), condition, outcomes },
        t
    )
}

/** What is missing where a row has nothing to read, by the start of its name. */
export const subjectOf = (field: RowField, t?: TFunction<'build'>) => {
    const base = plain(field)

    return words(t)(
        base.startsWith('release.version')
            ? 'rules.subject.version'
            : base === 'release.commit.branch'
              ? 'rules.subject.branch'
              : 'rules.subject.environment'
    )
}

/** A second line for a rule that holds something back and has a row written without its test. */
export function failingNote(rule: unknown, document: unknown, t?: TFunction<'build'>): string | undefined {
    const say = words(t)
    const then = member(rule, 'then')
    const holds = OUTCOMES.some(
        ([outcome]) => outcome !== 'recommend' && [member(then, outcome) ?? []].flat().length > 0
    )

    if (!holds || unreadable(rule, t)) return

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
                        : subjectOf(row.field, t)
                )
        )
    ]

    if (missing.length === 0) return

    const hidden = [member(then, 'hide') ?? []].flat().length > 0

    return say(hidden ? 'rules.failingHidden' : 'rules.failing', {
        missing: listed(missing, 'or', t)
    })
}
