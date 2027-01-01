// SPDX-License-Identifier: Apache-2.0
// The table of the rule tester: what one rule does to each button of each release. What is offered, whose
// recommendation shows and why another came to nothing is the server's to say; this puts it in words.

import type { Words } from '@grantgate/words'
import type { TFunction } from 'i18next'
import { actionsOf, environmentsOf, inShownOrder, releaseTypesOf } from './action-facts.ts'
import type { Judged, TestedPlace, TestedRelease, TriedTag } from './api.ts'
import { isObject, keyOf, member } from './draft-document.ts'
import { i18n } from './i18n.ts'
import { ruleName, rulesOf } from './rule-words.ts'

/** What the server said of the releases, with the draft it said it of. */
export interface Tried {
    releases: TestedRelease[]
    warnings: string[]
    /** What names each of `warnings`, in their order. */
    warningWords?: Array<Words | null> | undefined
    document: unknown
    /** The tag typed by hand that was asked about, and why it is no release. */
    sample?: TriedTag | undefined
    refusedCode?: string | undefined
    /** The server's own words where the page has none for this code. */
    refusedMessage?: string | undefined
    /** What names the sentences of `refusedMessage`, as the server sent it. */
    refusedWords?: unknown
}

export type Mark = 'recommended' | 'passed' | 'warn' | 'disable' | 'hide' | 'approval'

export interface Cell {
    marks: Mark[]
    /** Said instead of marks: no button, a release never tried, or a place that cannot be judged. */
    state?: 'absent' | 'untried' | 'unjudged'
    /** Where this holds, if not everywhere. */
    places?: string
}

export interface TriedRow {
    tag: string
    /** The one typed by hand. */
    sample: boolean
    /** The kind of release, where releases of several are shown. */
    type?: string | undefined
    /** Why the rule says nothing of it, or not all it could. */
    why: string[]
    /** What another rule recommends, and why this one's recommendation came to nothing. */
    elsewhere: string[]
    /** By action: one, unless places differ. */
    cells: Cell[][]
}

export interface Clash {
    tag: string
    mine: string
    rule: string
    theirs: string
    mineWins: boolean
}

export interface Table {
    actions: { id: string; name: string }[]
    rows: TriedRow[]
    /** The first release for which another rule recommends something else. */
    clash?: Clash | undefined
}

/** What one rule did on the releases of the last answer. */
export interface RuleHits {
    /** Whether it would recommend an action when it matches. */
    recommends: boolean
    /** How many releases were in the last answer. */
    total: number
    /** Releases its condition matched in at least one place. */
    matched: number
    /** Releases whose recommendation, in at least one place, is this rule's. */
    recommended: number
    /** Releases it could not be judged on, or that were not tried for room. */
    notJudged: number
}

type Place = string | null
type Rule = Record<string, unknown>

const HOLDING = [
    ['warn', 'warn'],
    ['disable', 'disable'],
    ['hide', 'hide'],
    ['requireApproval', 'approval']
] as const

const listOf = (of: unknown, key: string) => [member(of, key) ?? []].flat().map(String)
const recommendOf = (of: Rule | undefined) => String(member(member(of, 'then'), 'recommend') ?? '')

/** What the server says is recommended in a place, and by which rule. */
const shownIn = (release: TestedRelease, place: TestedPlace) => {
    const shown = release.recommended.find((each) => each.environment === place.environment)

    return shown ? { actionId: shown.actionId, ruleId: place.recommendedBy } : undefined
}

/** Whether a place has any of a rule's buttons; every place does for a rule that names none. */
function concernsOf(document: unknown, rule: Rule) {
    const items = inShownOrder(actionsOf(document))
    const then = isObject(rule.then) ? rule.then : {}
    const named = new Set(
        [recommendOf(rule), ...HOLDING.flatMap(([outcome]) => listOf(then, outcome))].filter(Boolean)
    )
    const runsIn = (action: string, place: Place) => {
        const found = items.find((each) => each.id === action)
        if (!found) return true
        const own = listOf(found.availability, 'environments')

        return place === null ? own.length === 0 : own.includes(place)
    }

    return (place: Place) => !named.size || [...named].some((id) => runsIn(id, place))
}

export function tableOf(
    { releases, document }: Tried,
    key: string,
    t: TFunction<'build'> = i18n.getFixedT(null, 'build')
): Table | undefined {
    const rules = rulesOf(document)
    const at = rules.findIndex((rule) => keyOf(rule) === key)
    const rule = rules[at]
    if (!rule) return

    const then = isObject(rule.then) ? rule.then : {}
    const mine = recommendOf(rule)
    const byId = (id: string | null) => rules.find((each) => each.id === id)
    const called = (id: string | null) => ruleName(byId(id) ?? { id }, t)

    const items = inShownOrder(actionsOf(document))
    const named = new Set([mine, ...HOLDING.flatMap(([outcome]) => listOf(then, outcome))].filter(Boolean))
    const actionNamed = (id: string) => {
        const found = items.find((each) => each.id === id)
        return found ? String(found.label || id) : t('tester.missingAction', { id })
    }
    const known = items.map((each) => String(each.id)).filter((id) => named.has(id))
    const lost = [...named].filter((id) => !known.includes(id))
    const actions = [...new Set([...known, ...lost])].map((id) => ({ id, name: actionNamed(id) }))

    const environments = environmentsOf(document)
    const placeName = (id: Place) =>
        id === null ? t('tester.noEnvironment') : (environments.find((each) => each.id === id)?.name ?? id)
    const placed = (ids: readonly Place[]) => ids.map(placeName).join(', ')
    /** Whether an action runs in a place: in its environments, or in none where it has none. */
    const runsIn = (action: string, place: Place) => {
        const found = items.find((each) => each.id === action)
        if (!found) return true
        const own = listOf(found.availability, 'environments')

        return place === null ? own.length === 0 : own.includes(place)
    }
    const types = releaseTypesOf(document)
    const several = new Set(releases.map(({ type }) => type)).size > 1
    let clash: Clash | undefined

    /** The environments the rule looks at and nothing can be judged in. */
    const unread = (release: TestedRelease) => {
        const kinds = listOf(rule.appliesTo, 'releaseTypes')
        const within = listOf(rule.appliesTo, 'environments')
        if (kinds.length && !kinds.includes(release.type)) return []

        return release.unreadable.filter((id) => !within.length || within.includes(id))
    }
    const concerns = concernsOf(document, rule)
    const readsEnvironment = /\benvironment\b/.test(String(rule.when))

    const rows = releases.map((release): TriedRow => {
        const type = several
            ? (types.find((each) => each.id === release.type)?.name ?? release.type)
            : undefined
        const places = release.places
        if (!release.rules || !places) {
            return {
                tag: release.tag,
                sample: release.id === null,
                type,
                why: [t('tester.notTriedRoom')],
                elsewhere: [],
                cells: actions.map(() => [{ marks: [], state: 'untried' }])
            }
        }
        const judged = release.rules[at]?.judged ?? []
        const judgedAt = (place: Place) => judged.find((each) => each.environments.includes(place))

        const cellIn = (place: TestedPlace, action: string): Cell => {
            const { result, limit } = judgedAt(place.environment) ?? {}
            if (!place.offered.includes(action)) {
                // What a rule names and could not be judged for want of room has no button there either.
                const spent = result === 'not_judged' && limit === 'together' && named.has(action)

                return { marks: [], state: spent ? 'unjudged' : 'absent' }
            }
            if (!result || result === 'not_matched') return { marks: [] }

            const held = HOLDING.flatMap(([outcome, mark]) =>
                listOf(then, outcome).includes(action) ? [mark] : []
            )
            // A rule that cannot be judged hides nothing: it holds back what it would have hidden.
            if (result === 'not_judged') {
                return { marks: [...new Set(held.map((mark) => (mark === 'hide' ? 'disable' : mark)))] }
            }
            if (action !== mine) return { marks: held }
            const shown = shownIn(release, place)

            return { marks: [shown?.actionId === action ? 'recommended' : 'passed', ...held] }
        }
        const blind = unread(release)
        const said = whyOf(judged, blind, placed, readsEnvironment, concerns, t)
        const within = listOf(rule.appliesTo, 'environments')
        const looks = (place: Place) => !within.length || (place !== null && within.includes(place))
        const cells = actions.map(({ id }): Cell[] => {
            const groups = new Map<string, { cell: Cell; in: Place[] }>()
            for (const place of places) {
                if (!runsIn(id, place.environment)) continue
                const cell = cellIn(place, id)
                const group = groups.get(JSON.stringify(cell)) ?? { cell, in: [] }
                group.in.push(place.environment)
                groups.set(JSON.stringify(cell), group)
            }
            const [first] = groups.values()
            // Every place the rule looks at is one that could not be judged: the others say nothing of it.
            const reached = [...groups.values()].some((group) => group.in.some(looks))
            if (blind.some((each) => runsIn(id, each)) && !reached) return [{ marks: [], state: 'unjudged' }]
            // Its action runs in no place that was judged: in one that could not be, or in none at all.
            if (!first) {
                const state = release.unreadable.some((each) => runsIn(id, each)) ? 'unjudged' : 'absent'
                return [{ marks: [], state }]
            }
            if (groups.size === 1) return [first.cell]

            return [...groups.values()].map((group) => ({ ...group.cell, places: placed(group.in) }))
        })

        const lines = new Map<string, { action: string; in: Place[] }>()
        const add = (line: string, action: string, place: Place) => {
            const found = lines.get(line) ?? { action, in: [] }
            found.in.push(place)
            lines.set(line, found)
        }
        for (const place of places) {
            const shown = shownIn(release, place)
            if (shown && shown.ruleId !== rule.id) {
                const by = shown.ruleId ? t('tester.byRule', { rule: called(shown.ruleId) }) : ''
                add(
                    t('tester.recommends', { action: actionNamed(shown.actionId), by }),
                    shown.actionId,
                    place.environment
                )
            }
            for (const passed of place.passed) {
                const wanted = recommendOf(byId(passed.ruleId))
                if (!runsIn(wanted, place.environment)) continue
                if (passed.reason === 'outranked' && (passed.ruleId === rule.id || passed.by === rule.id)) {
                    const other = passed.by === rule.id ? passed.ruleId : passed.by
                    clash ??= {
                        tag: release.tag,
                        mine: actionNamed(mine),
                        rule: called(other),
                        theirs: actionNamed(recommendOf(byId(other))),
                        mineWins: passed.by === rule.id
                    }
                }
                if (passed.ruleId !== rule.id) continue
                // Said already by the line of what that rule recommends.
                if (passed.reason === 'outranked' && shown && shown.ruleId === passed.by) continue
                const by =
                    passed.by === rule.id
                        ? t('tester.thisRule')
                        : t('tester.namedRule', { rule: called(passed.by) })
                const words = {
                    outranked: t('tester.comesFirst', { by }),
                    held: t('tester.holdsBack', { by }),
                    not_offered: t('tester.buttonNotOffered'),
                    not_judged: t('tester.conditionNotJudged'),
                    too_much: t(passed.by ? 'tester.tooMuchFrom' : 'tester.tooMuch', { by })
                }
                add(t('tester.notRecommended', { reason: words[passed.reason] }), wanted, place.environment)
            }
        }
        const elsewhere = [...lines].map(([line, { action, in: ids }]) => {
            const everywhere = places.filter((place) => runsIn(action, place.environment))
            return ids.length === everywhere.length
                ? line
                : t('tester.inPlacesAfterNoStop', { line, places: placed(ids) })
        })

        return { tag: release.tag, sample: release.id === null, type, why: said, elsewhere, cells }
    })

    return { actions, rows, clash }
}

/** For each rule of the document, how many of the last releases it matched, or could not be judged on. */
export function countsOf({ releases, document }: Tried): Map<string, RuleHits> {
    const rules = rulesOf(document)
    const counts = new Map<string, RuleHits>()

    rules.forEach((rule, at) => {
        const key = keyOf(rule)
        if (key === undefined) return
        // A condition left out is filled in as `true` to check what is written, but is no count of a match.
        if (typeof rule.when !== 'string' || !rule.when.trim()) return

        const kinds = listOf(rule.appliesTo, 'releaseTypes')
        const environments = listOf(rule.appliesTo, 'environments')
        const concerns = concernsOf(document, rule)
        let matched = 0
        let recommended = 0
        let notJudged = 0

        for (const release of releases) {
            if (kinds.length && !kinds.includes(release.type)) continue
            if (!release.rules) {
                notJudged += 1
                continue
            }
            const judged = release.rules[at]?.judged ?? []
            if (judged.some((each) => each.result === 'matched')) {
                matched += 1
            } else {
                const blind = release.unreadable.some(
                    (id) => concerns(id) && (!environments.length || environments.includes(id))
                )
                if (judged.some((each) => each.result === 'not_judged') || blind) notJudged += 1
            }
            if (release.places?.some((place) => shownIn(release, place)?.ruleId === rule.id)) {
                recommended += 1
            }
        }

        counts.set(key, {
            recommends: recommendOf(rule) !== '',
            total: releases.length,
            matched,
            recommended,
            notJudged
        })
    })

    return counts
}

/** What an error of a condition means to whoever wrote it. */
const FAILURES = {
    'EXP-200': 'tester.failure.exp200',
    'EXP-201': 'tester.failure.exp201',
    'EXP-202': 'tester.failure.exp202',
    'EXP-203': 'tester.failure.exp203',
    'EXP-206': 'tester.failure.exp206'
} as const

const ADVICE = {
    'EXP-200': 'tester.advice.exp200',
    'EXP-201': 'tester.advice.exp201',
    'EXP-202': 'tester.advice.exp202',
    'EXP-203': 'tester.advice.exp203',
    'EXP-206': 'tester.advice.exp206'
} as const

/** Where the condition by itself is not why there was no room. */
const LIMITED = {
    together: 'tester.limited.together',
    release: 'tester.limited.release'
} as const

const LIMITED_ADVICE = {
    together: 'tester.limitedAdvice.together',
    release: 'tester.limitedAdvice.release'
} as const

/** Why a rule says nothing of a release, or not all it could, in sentences. */
type WhyClause =
    | { kind: 'notMet'; environments: readonly Place[] }
    | { kind: 'met'; environments: readonly Place[] }
    | {
          kind: 'couldNotJudge'
          failure:
              | (typeof FAILURES)[keyof typeof FAILURES]
              | (typeof LIMITED)[keyof typeof LIMITED]
              | undefined
          advice:
              | (typeof ADVICE)[keyof typeof ADVICE]
              | (typeof LIMITED_ADVICE)[keyof typeof LIMITED_ADVICE]
              | undefined
          code: string | undefined
          environments: readonly Place[]
      }
    | { kind: 'reasonFailed'; code: string | undefined; environments: readonly Place[] }
    | { kind: 'nowhere' }

/** What a judged result says of a place, kept as data: the failure, the advice, and the place shape. */
function clauseOf({
    result,
    code,
    failed,
    limit,
    bare,
    readsEnvironment,
    environments
}: {
    result: Judged['result']
    code: string | null
    failed: Judged['failed']
    limit?: Judged['limit'] | undefined
    bare: boolean
    readsEnvironment: boolean
    environments: readonly Place[]
}): WhyClause {
    if (result === 'not_matched') return { kind: 'notMet', environments }
    if (result === 'matched' && failed === 'reason')
        return { kind: 'reasonFailed', code: code ?? undefined, environments }
    if (result === 'matched') return { kind: 'met', environments }
    if (result === 'not_judged' && code === 'EXP-200' && bare && readsEnvironment) return { kind: 'nowhere' }

    return {
        kind: 'couldNotJudge',
        failure: limit ? LIMITED[limit] : code ? FAILURES[code as keyof typeof FAILURES] : undefined,
        advice: limit ? LIMITED_ADVICE[limit] : code ? ADVICE[code as keyof typeof ADVICE] : undefined,
        code: code ?? undefined,
        environments
    }
}

/** The clause in the language shown now, with its places where they differ. */
function clauseWords(clause: WhyClause, places: string | undefined, t: TFunction<'build'>): string {
    if (clause.kind === 'notMet') {
        return places ? t('tester.notMetIn', { places }) : t('tester.notMet')
    }
    if (clause.kind === 'met') {
        return places ? t('tester.metIn', { places }) : ''
    }
    if (clause.kind === 'reasonFailed') {
        return places
            ? t('tester.reasonFailedIn', { code: clause.code, places })
            : t('tester.reasonFailed', { code: clause.code })
    }
    if (clause.kind === 'nowhere') {
        return t('tester.nowhere', {
            failure: t('tester.nowhereFailure'),
            advice: t('tester.nowhereAdvice')
        })
    }

    const failure = clause.failure ? t(clause.failure) : t('tester.genericFailure', { code: clause.code })
    const advice = clause.advice ? t(clause.advice) : t('tester.genericAdvice')

    return places
        ? t('tester.couldNotJudgeIn', { places, failure, advice })
        : t('tester.couldNotJudge', { failure, advice })
}

function whyOf(
    every: readonly Judged[],
    /** Where the rule looks and nothing can be judged. */
    unread: readonly string[],
    placed: (ids: readonly Place[]) => string,
    readsEnvironment: boolean,
    concerns: (place: Place) => boolean,
    t: TFunction<'build'>
): string[] {
    const shown = unread.filter(concerns)
    const blind = shown.length ? [t('tester.notJudgedIn', { places: placed(shown) })] : []
    const judged = every.flatMap((each) => {
        const environments = each.environments.filter(concerns)
        const bare = each.environments.every((place) => place === null)

        return environments.length ? [{ ...each, environments, bare }] : []
    })
    if (!judged.length) {
        if (blind.length) return blind
        return [every.length || unread.length ? t('tester.buttonsElsewhere') : t('tester.notThisRelease')]
    }

    const clauses = judged.map((each) => clauseOf({ ...each, readsEnvironment }))
    const differ = new Set(clauses.map((clause) => JSON.stringify(clause))).size > 1
    const lines = clauses.map((clause) =>
        clauseWords(clause, differ && clause.kind !== 'nowhere' ? placed(clause.environments) : undefined, t)
    )
    const why = differ ? lines.join(' ') : lines[0]

    return [...(why ? [why] : []), ...blind]
}
