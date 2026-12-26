// SPDX-License-Identifier: Apache-2.0
// What all the conditions of one unit of work may take together (work-budget.ts).

import { describe, expect, it } from 'vitest'
import { conditionsOn, evaluateCondition } from './cel.ts'
import type { WorkBudget } from './cel-library.ts'

const UNITS = 100_000_000
const newWorkBudget = (units = UNITS): WorkBudget => ({
    left: units,
    compiled: new Set(),
    share: 0,
    why: 'too much together'
})

const facts = {
    release: {
        tag: `v1.2.3-${'a'.repeat(1000)}`,
        changes: Array.from({ length: 100 }, (_, n) => ({ sha: `${n}`, message: 'abc '.repeat(250) }))
    },
    now: new Date(0)
}
const holds = (source: string, work?: WorkBudget) => evaluateCondition(source, facts, 'rule.when', work)
const spent = expect.objectContaining({ code: 'EXP-203', message: 'Cost budget exceeded: too much together' })

/** What asking `source` takes of a budget. */
function takes(source: string, work = newWorkBudget()) {
    const before = work.left

    holds(source, work)

    return before - work.left
}

const SEARCHING = 'release.changes.all(c, c.message.matches("abc"))'
const REGEX = 'release.tag.matches("v1[a-z0-9.-]{900}")'

describe('the budget of a unit of work', () => {
    it('is taken from by every condition asked with it, and refuses all once one finds it spent', () => {
        const work = newWorkBudget(Math.floor(takes(SEARCHING) * 1.5))

        expect(holds(SEARCHING, work)).toBe(true)
        expect(() => holds(SEARCHING, work)).toThrow(spent)
        // Cheap as it is, and whatever is asked afterwards.
        expect(() => holds('true', work)).toThrow(spent)
        expect(work.left).toBeLessThan(0)
    })

    it('counts a pattern compiled once, and the same whether it was kept already or not', () => {
        const first = takes(REGEX)
        // Kept from the first ask: a unit of work is charged as if it were not.
        expect(takes(REGEX)).toBe(first)

        const work = newWorkBudget()
        expect(takes(REGEX, work)).toBe(first)
        const second = takes(REGEX, work)
        expect(second).toBeLessThan(first)
        expect(takes(REGEX, work)).toBe(second)
    })

    it('leaves each condition its own budget, whose refusal is not the unit of work’s', () => {
        const work = newWorkBudget()
        const over = ['zz', 'yy']
            .map((end) => `release.changes.exists(c, c.message.matches("abc.{0,300}${end}"))`)
            .join(' || ')

        expect(() => holds(over, work)).toThrow(
            expect.objectContaining({ code: 'EXP-203', message: expect.not.stringContaining('together') })
        )
        expect(work.left).toBeGreaterThanOrEqual(UNITS - 10_000_000)
        expect(holds(SEARCHING, work)).toBe(true)
    })

    it('is shared by the conditions of one set of facts', () => {
        const work = newWorkBudget(Math.floor(takes(SEARCHING) * 1.5))
        const asked = conditionsOn(facts, 'rule.when', work)

        expect(asked(SEARCHING)).toBe(true)
        expect(() => asked(SEARCHING)).toThrow(spent)
    })
})
