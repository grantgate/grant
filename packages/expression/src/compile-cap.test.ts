// SPDX-License-Identifier: Apache-2.0
// What the regexes of one check may cost. Every test has patterns of its own, as what is compiled is kept.

import { RE2JS } from 're2js'
import { describe, expect, it, vi } from 'vitest'
import { compileCel, evaluateCel } from './cel.ts'
import { newPatternCap } from './cel-library.ts'
import { compilingFreely, compilingWithin, OverCap, type PatternCap } from './compile-cap.ts'
import { checkGlobRegex, re2FullMatch } from './functions.ts'
import { checkPattern, isKept, programSize, searchUnits, TOO_LARGE } from './re2-library.ts'

const UNITS = 60_000_000

/** What `pattern` takes off a cap that nothing is paid from. */
const priceOf = (pattern: string) => newPatternCap(UNITS).price(pattern)

const compile = (cap: PatternCap, ...patterns: string[]) =>
    compilingWithin(cap, () => {
        for (const pattern of patterns) checkPattern(pattern)
    })

const paid = (cap: PatternCap) => UNITS - cap.left

/** The error `run` throws. */
function thrownBy(run: () => unknown): Error {
    try {
        run()
    } catch (error) {
        return error as Error
    }

    throw new Error('it did not throw')
}

describe('the price of a pattern', () => {
    it('is what compiling it is charged at, where that is the most', () => {
        // 1000 a character, and 8000 for one of a pattern that folds case.
        expect(priceOf('a'.repeat(200))).toBe(200_000)
        expect(priceOf(`(?i)${'a'.repeat(196)}`)).toBe(1_600_000)
    })

    it('is at least a share of the cap, so that some 900 fit', () => {
        expect(priceOf('a')).toBe(Math.ceil(UNITS / 900))
    })

    it('is that of a glob where a glob is translated to it, which compiles far faster', () => {
        const long = 'g'.repeat(200)
        const cap = newPatternCap(UNITS)

        expect(cap.price(long, true)).toBe(Math.ceil(UNITS / 900))
        expect(cap.price(long)).toBe(200_000)
        // Where its share is less than what compiling it takes.
        expect(newPatternCap(900).price(long, true)).toBe(100 + 10 * 200)
    })

    it('is its share of the cap by the memory it takes, so that what fits is all kept', () => {
        // Programs of some 70,000 instructions, 28 MB each.
        const large = (n: number) => `large${n}${'a{1000}'.repeat(70)}`
        const cap = newPatternCap(UNITS)

        compile(cap, large(0), large(1), large(2))

        expect(() => compile(cap, large(3))).toThrow(OverCap)
        expect([0, 1, 2].every((n) => isKept(large(n)))).toBe(true)
        expect([0, 1, 2].reduce((sum, n) => sum + programSize(large(n)), 0) * 400).toBeLessThan(1e8)
    })
})

describe('compiling within a cap', () => {
    it('takes each pattern off once, whether or not it is kept compiled', () => {
        checkPattern('once-kept')
        const cap = newPatternCap(UNITS)

        compile(cap, 'once-kept', 'once-new', 'once-kept', 'once-new')

        expect(paid(cap)).toBe(priceOf('once-kept') + priceOf('once-new'))
    })

    it('compiles no more once one is refused, though it would fit, and still gives what is paid for', () => {
        const cap = newPatternCap(priceOf('small-1') * 2)
        const long = 'b'.repeat(500)

        compile(cap, 'small-1')
        expect(() => compile(cap, long)).toThrow(OverCap)
        expect(() => compile(cap, 'small-2')).toThrow(OverCap)
        expect(isKept('small-2')).toBe(false)
        compile(cap, 'small-1')
    })

    it.each([
        ['as a glob first', [true, false, true]],
        ['as a regex first', [false, true, false]]
    ])('takes the dearer price of one that is read both ways, read %s', (name, readings) => {
        const pattern = `^both-${name.replaceAll(' ', '-')}${'x'.repeat(200)}$`
        const cap = newPatternCap(UNITS)

        compilingWithin(cap, () => {
            for (const glob of readings) (glob ? checkGlobRegex : checkPattern)(pattern)
        })

        expect(paid(cap)).toBe(priceOf(pattern))
        expect(priceOf(pattern)).toBeGreaterThan(newPatternCap(UNITS).price(pattern, true))
    })

    it('takes each search off as often as it is made, at twice what a condition is charged', () => {
        const pattern = 'searched-[ab]*'
        const value = `searched-${'ab'.repeat(400)}`
        const cap = newPatternCap(UNITS)

        compilingWithin(cap, () => {
            re2FullMatch(value, pattern)
            re2FullMatch(value, pattern)
        })

        expect(paid(cap)).toBe(priceOf(pattern) + 4 * searchUnits(programSize(pattern), value.length))
    })

    it('makes no search that there are no units for', () => {
        const pattern = 'unsearched-[ab]*'
        // Enough to compile it, at 1000 a character, and next to nothing over.
        const cap = newPatternCap(1000 * pattern.length + 100)

        expect(() => compilingWithin(cap, () => re2FullMatch('unsearched-'.repeat(50), pattern))).toThrow(
            OverCap
        )
        expect(() => compile(cap, 'unsearched-next')).toThrow(OverCap)
    })

    it('takes nothing for a pattern too long to be compiled, which says so under any cap', () => {
        const cap = newPatternCap(0)

        for (let n = 0; n < 15; n += 1) {
            expect(() => compile(cap, `(?i)${'a'.repeat(600)}-${n}`)).toThrow(
                'Regex is longer than 512 characters'
            )
        }
        expect([cap.left, cap.refused, cap.paid.size]).toEqual([0, 0, 0])
    })

    it('does not count a pattern that is Grant’s own', () => {
        const cap = newPatternCap(0)

        compilingWithin(cap, () => compilingFreely(() => checkPattern('own-pattern')))

        expect([cap.left, cap.refused]).toEqual([0, 0])
    })
})

describe('a pattern that is refused', () => {
    it.each([
        ['no regex', 'refused-once-(', 'EXP-130'],
        ['too large', `refused-once-${'(?:abcdefg){1000}'.repeat(15)}`, 'EXP-130']
    ])('is compiled once however often it is asked about: %s', (_, pattern, code) => {
        const first = thrownBy(() => checkPattern(pattern))
        const compiles = vi.spyOn(RE2JS, 'compile')
        const said = first.message
        // Whoever gets an error may add to it, which the next is not to see.
        first.message = 'changed'
        const second = thrownBy(() => checkPattern(pattern))

        expect(compiles).not.toHaveBeenCalled()
        expect(second).not.toBe(first)
        expect(second).toMatchObject({ code, message: said })
        compiles.mockRestore()
    })

    it('says the same of each condition that holds it', () => {
        const condition = (space: string) =>
            `release.tag.matches("twice-${'(?:abcdefg){1000}'.repeat(15)}")${space}`
        const said = compileCel(condition(''), 'rule.when').issues

        expect(said.map(({ message }) => message)).toEqual([expect.stringContaining(TOO_LARGE)])
        expect(compileCel(condition(' '), 'rule.when').issues).toEqual(said)
        expect(compileCel(condition('  '), 'rule.when').issues).toEqual(said)
    })
})

describe('a condition read within a cap', () => {
    const condition = (pattern: string) => `release.tag.matches("${pattern}")`
    const read = (cap: PatternCap, source: string) =>
        compilingWithin(cap, () => compileCel(source, 'rule.when'))

    it('says nothing of a literal left out, and is read again by whoever can pay', () => {
        const source = condition('left-(out')
        const none = newPatternCap(0)

        expect(read(none, source).issues).toEqual([])
        expect(none.refused).toBe(1)
        expect(compileCel(source, 'rule.when').issues.map(({ code }) => code)).toEqual(['EXP-130'])
    })

    it('pays for what a kept one asked for, and is read as new where it cannot', () => {
        const source = `${condition('again-a')} || ${condition('again-(b')}`
        const cold = newPatternCap(UNITS)
        const said = read(cold, source).issues

        // Kept now, for whoever reads it under no cap too.
        compileCel(source, 'rule.when')
        const warm = newPatternCap(UNITS)

        expect(read(warm, source).issues).toEqual(said)
        expect(paid(warm)).toBe(paid(cold))
        expect(paid(warm)).toBe(priceOf('again-a') + priceOf('again-(b'))
        expect(read(newPatternCap(0), source).issues).toEqual([])
    })

    it('leaves a run as it was: under no cap', () => {
        const source = condition('run-v[0-9]+')
        read(newPatternCap(0), source)
        const { program } = compileCel(source, 'rule.when')

        expect(program && evaluateCel(program, { release: { tag: 'run-v1' } }).value).toBe(true)
    })
})
