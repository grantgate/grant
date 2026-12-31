// SPDX-License-Identifier: Apache-2.0
// Advice at publish on what an announce may leave out and a condition is given cut: the lists of a release
// (`runRuleContext`). A condition that answers where Grant was never told, or that cannot reach what was
// cut, is warned of. A route reads its event, which carries no change list.

import type { ProjectConfig } from '@grantgate/config-model'
import {
    type Comparison,
    comparisonsOf,
    MAX_FACT_CHANGES,
    mentionedNames,
    type Operand
} from '@grantgate/expression'
import { said } from '@grantgate/words'
import { type ConditionPlace, whereOf } from './condition-names.ts'
import { type Found, piece, type Told, told, worded } from './told.ts'

/** The facts of a release that are null where Grant was sent no list. */
const TOLD = ['authors', 'changes', 'changesTruncated']

/** The one of them that is named, as `release.<fact>`. */
const factOf = ([namespace, name, ...below]: ReadonlyArray<string | number>) =>
    namespace === 'release' && below.length === 0 ? TOLD.find((fact) => fact === name) : undefined

const listOf = (fact: string) => (fact === 'authors' ? 'authors' : 'changes')

const sent = (fact: string) =>
    `\`release.${fact}\` is null for a release that was sent no ${listOf(fact)}, and`

const isNull = (operand: Operand) => 'literal' in operand && operand.literal === null

const numberOf = (operand: Operand) =>
    'literal' in operand && (typeof operand.literal === 'number' || typeof operand.literal === 'bigint')
        ? Number(operand.literal)
        : undefined

const countsChanges = (operand: Operand) =>
    'call' in operand && operand.call === 'size' && operand.of?.join('.') === 'release.changes'

/** A comparison with its sides the other way round. */
const MIRRORED: Partial<Record<Comparison['op'], Comparison['op']>> = {
    '<': '>',
    '<=': '>=',
    '>': '<',
    '>=': '<='
}

/**
 * Whether a number of changes compared so, which counts no more than are given, answers otherwise than the
 * number there are.
 */
function answersWrong(op: Comparison['op'], limit: number) {
    // `> 250` and `<= 250` part 250 from more; `>= 250` and `< 250` do not.
    return op === '>=' || op === '<' ? limit > MAX_FACT_CHANGES : limit >= MAX_FACT_CHANGES
}

/** What to add to a condition that is to stay a guard of a longer list: true shows, where a rule holds. */
const GUARD = {
    rule: () =>
        said('lists.guard_rule', {
            message:
                'To hold for a longer list too, add `|| release.changesTruncated`; beside a check for `!= null` that goes inside it: `release.changes != null && (… || release.changesTruncated)`.'
        }),
    shown: () =>
        said('lists.guard_shown', {
            message:
                'To stay hidden for a longer list, add `&& !release.changesTruncated` to the whole, as in `(…) && !release.changesTruncated`; beside a check for `== null` that goes inside it: `release.changes == null || (… && !release.changesTruncated)`.'
        })
}

export function conditionListCheck(config: ProjectConfig) {
    return (place: ConditionPlace, source: string): Found[] => {
        if (place.context === 'routing.when' || whereOf(config, place).length === 0) return []

        const mentions = mentionedNames(source, place.context)
        /** Each side of each comparison, with what it is compared with. */
        const sides = comparisonsOf(source, place.context).flatMap(({ op, left, right }) => [
            { op, side: left, other: right, first: true },
            { op, side: right, other: left, first: false }
        ])
        const named = (side: Operand) => ('name' in side ? factOf(side.name) : undefined)
        /** Facts the condition asks about against null; the changes and whether there are more go together. */
        const asked = new Set(
            sides.flatMap(({ op, side, other }) => {
                const fact = op !== 'in' && isNull(other) ? named(side) : undefined

                return fact ? TOLD.filter((each) => listOf(each) === listOf(fact)) : []
            })
        )
        const compared = sides.flatMap(({ op, side, other, first }) => {
            const fact = named(side)
            // `in` answers of what is looked for, and fails where it has nothing to look in.
            const answers = op === '==' || op === '!=' || (op === 'in' && first)

            if (!fact || !answers || isNull(other) || asked.has(fact)) return []

            const why = said('EXP-123.compared', {
                params: { fact, list: listOf(fact), op },
                message: `${sent(fact)} \`${op}\` answers there all the same. Say what holds then: \`release.${fact} == null || …\` for a condition that is to hold, or \`release.${fact} != null && …\` for one that is not.`
            })

            return [piece(why)]
        })
        const present = mentions.flatMap(({ path, present }) => {
            const fact = present ? factOf(path) : undefined

            if (!fact || asked.has(fact)) return []

            const why = said('EXP-123.present', {
                params: { fact, list: listOf(fact) },
                message: `${sent(fact)} \`has()\` or \`in\` is true of it all the same. Ask \`release.${fact} != null\`.`
            })

            return [piece(why)]
        })

        const changes = mentions.filter(({ path }) => path[0] === 'release' && path[1] === 'changes')
        // A read of the list itself, or a look for a value in it; a position is among the ones given.
        const reads = changes.filter(
            ({ path, asked, present }) =>
                (path.length === 2 && !asked) || (present && typeof path[2] === 'string')
        )
        const counts = sides.filter(({ side }) => countsChanges(side))
        /** Comparisons with `[]`, which read nothing a longer list would have. */
        const emptiness = sides.filter(
            ({ op, side, other }) =>
                named(side) === 'changes' &&
                (op === '==' || op === '!=') &&
                'list' in other &&
                other.list.length === 0
        )
        const more = mentions.some(
            ({ path, asked }) => !asked && path.join('.') === 'release.changesTruncated'
        )
        const guard = () => piece((place.context === 'rule.when' ? GUARD.rule : GUARD.shown)())
        const params = { max: MAX_FACT_CHANGES }
        // What only counts them, or asks whether there are any, is judged by what it compares with.
        const missed: Told[] = []
        if (!more && reads.length > counts.length + emptiness.length) {
            const why = said('EXP-123.missed', {
                params,
                message: `A condition is given the newest ${MAX_FACT_CHANGES} changes, so this one may miss an older one.`
            })
            missed.push(told`${piece(why)} ${guard()}`)
        }
        const wrong = counts.some(({ op, other, first }) => {
            const limit = numberOf(other)

            return limit !== undefined && answersWrong(first ? op : (MIRRORED[op] ?? op), limit)
        })
        const past: Told[] = []
        if (!more && wrong) {
            const why = said('EXP-123.past', {
                params,
                message: `A condition is given at most ${MAX_FACT_CHANGES} changes, so \`size(release.changes)\` compared this way answers wrong of a longer list.`
            })
            past.push(told`${piece(why)} ${guard()}`)
        }

        // A code of its own: none of these is a type or a null that stops the condition.
        const all = [...compared, ...present, ...missed, ...past]

        return [...new Map(all.map((why) => [why.message, why])).values()].map((why) => ({
            code: 'EXP-123',
            severity: 'warning',
            ...worded(why)
        }))
    }
}
