// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest'
import { compileCel } from './cel.ts'
import {
    globMatches,
    re2Find,
    re2FullMatch,
    re2GroupNames,
    re2Groups,
    re2Matches,
    semver,
    semverCompare,
    semverSatisfies,
    timeOfDay
} from './functions.ts'

describe('semver', () => {
    it('parses SemVer 2.0 with an optional v prefix', () => {
        expect(semver('v1.2.3-rc.1+build.5')).toEqual({
            major: 1n,
            minor: 2n,
            patch: 3n,
            prerelease: 'rc.1',
            build: 'build.5'
        })
    })

    it.each(['1.2', '01.2.3', '1.2.3-', 'latest', ''])('rejects %j', (value) => {
        expect(() => semver(value)).toThrowError(expect.objectContaining({ code: 'EXP-401' }))
    })

    it.each([
        ['1.0.0', '2.0.0', -1n],
        ['1.10.0', '1.9.0', 1n],
        ['1.0.0-alpha', '1.0.0', -1n],
        ['1.0.0-alpha', '1.0.0-alpha.1', -1n],
        ['1.0.0-alpha.beta', '1.0.0-beta', -1n],
        ['1.0.0-beta.2', '1.0.0-beta.11', -1n],
        ['1.0.0-rc.1', '1.0.0-beta.11', 1n],
        ['1.0.0+a', '1.0.0+b', 0n]
    ])('compares %s with %s', (a, b, expected) => {
        expect(semverCompare(a, b)).toBe(expected)
    })

    it.each([
        ['1.4.0', '^1.2.0', true],
        ['2.0.0', '^1.2.0', false],
        ['0.2.5', '^0.2.0', true],
        ['0.3.0', '^0.2.0', false],
        ['0.0.3', '^0.0.3', true],
        ['0.0.4', '^0.0.3', false],
        ['1.2.9', '~1.2.0', true],
        ['1.3.0', '~1.2.0', false],
        ['1.9.0', '1.x', true],
        ['2.0.0', '1.x', false],
        ['5.0.0', '*', true],
        ['1.5.0', '>=1.2.0 <2.0.0', true],
        ['2.0.0', '>=1.2.0 <2.0.0', false],
        ['3.1.0', '^1.0.0 || ^3.0.0', true],
        ['1.2.3', '=1.2.3', true],
        ['1.2.4', '1.2.3', false],
        ['1.2.9', '1.2', true],
        ['1.3.0', '>1.2', true],
        ['1.2.9', '>1.2', false],
        ['1.2.9', '<=1.2', true],
        ['1.3.0', '<=1.2', false],
        ['0.9.0', '^0', true],
        ['1.4.0-rc.1', '>=1.4.0-rc.0 <2.0.0', true],
        ['1.4.0-rc.1', '^1.4.0-rc.0', true],
        ['1.4.0-alpha', '>=1.4.0-rc.0', false],
        ['1.5.0-rc.1', '^1.0.0', false],
        ['1.5.0-rc.1', '>=1.4.0-rc.0', false],
        ['1.5.0', '>=1.4.0-rc.0', true]
    ])('%s satisfies %s → %s', (value, range, expected) => {
        expect(semverSatisfies(value, range)).toBe(expected)
    })

    it.each(['>=1 ||', '^1.2.3.4', '~a.b', '1.2-rc', '^*', '01.2.3'])('rejects range %j', (range) => {
        expect(() => semverSatisfies('1.0.0', range)).toThrowError(
            expect.objectContaining({ code: 'EXP-402' })
        )
    })
})

// Each comparator of a range is compared with the version: what is read of the version is read once.
describe('a version compared with a long range', () => {
    afterEach(() => vi.restoreAllMocks())

    it('takes its prerelease apart once, and reads each identifier once', () => {
        const digits = '9'.repeat(5000)
        const split = vi.spyOn(String.prototype, 'split')
        const read = vi.spyOn(RegExp.prototype, 'test')

        expect(semverSatisfies(`1.0.0-${digits}.1`, '>1.0.0-1 '.repeat(500))).toBe(true)
        expect(split.mock.contexts.filter((of) => String(of) === `${digits}.1`)).toHaveLength(1)
        expect(read.mock.calls.filter(([of]) => of === digits)).toHaveLength(1)
    })
})

// Every alternative is read, whichever of them answers.
describe('a range with alternatives', () => {
    it.each(['<2.0.0 || oops', '>=0.0.0 || ^x.y', '1.x || || 2.x'])('is refused whole: %s', (range) => {
        expect(() => semverSatisfies('1.0.0', range)).toThrowError(
            expect.objectContaining({ code: 'EXP-402' })
        )
    })
})

describe('glob', () => {
    it.each([
        ['src/main.ts', 'src/*.ts', true],
        ['src/a/main.ts', 'src/*.ts', false],
        ['src/a/main.ts', 'src/**', true],
        ['src/a/b/main.ts', 'src/**/*.ts', true],
        ['a.ts', '?.ts', true],
        ['ab.ts', '?.ts', false],
        ['b.ts', '[abc].ts', true],
        ['d.ts', '[!abc].ts', true],
        ['a.ts', '[!abc].ts', false],
        ['a+b(c).ts', 'a+b(c).ts', true],
        ['axb', 'a.b', false],
        ['README.md', '**/*.md', true],
        ['docs/a/b.md', '**/*.md', true],
        ['apps/b', 'apps/**/b', true],
        ['apps/x/y/b', 'apps/**/b', true],
        ['apps/xb', 'apps/**/b', false]
    ])('%s ~ %s → %s', (value, glob, expected) => {
        expect(globMatches(value, glob)).toBe(expected)
    })

    it('rejects an unclosed class', () => {
        expect(() => globMatches('a', '[a')).toThrowError(expect.objectContaining({ code: 'EXP-403' }))
    })
})

describe('re2FullMatch and re2Groups', () => {
    it('matches the whole value only', () => {
        expect(re2FullMatch('mobile-v1.4.2', 'mobile-v[0-9.]+')).toBe(true)
        expect(re2FullMatch('xmobile-v1.4.2', 'mobile-v[0-9.]+')).toBe(false)
        expect(re2FullMatch('mobile-v1.4.2-rc', 'mobile-v[0-9.]+')).toBe(false)
    })

    it('returns the named groups of the first match', () => {
        expect(
            re2Groups('build-2026-12-08', '(?P<major>\\d{4})-(?P<minor>\\d{2})-(?P<patch>\\d{2})')
        ).toEqual({
            major: '2026',
            minor: '12',
            patch: '08'
        })
        expect(re2Groups('v7', 'v(?P<major>\\d+)(?:-(?P<prerelease>\\w+))?')).toEqual({ major: '7' })
        expect(re2Groups('nope', '(?P<major>\\d+)')).toBeUndefined()
    })
})

describe('re2Find and re2GroupNames', () => {
    it('returns the first match from a position, with its groups and where it is', () => {
        expect(re2Find('a-2026.12 b-2027.01', '(\\d{4})\\.(\\d{2})')).toEqual({
            groups: ['2026.12', '2026', '12'],
            start: 2,
            end: 9
        })
        expect(re2Find('a-2026.12 b-2027.01', '(\\d{4})\\.(\\d{2})', 3)?.groups[0]).toBe('2027.01')
        expect(re2Find('v1', '(\\d)(x)?')).toEqual({ groups: ['1', '1', ''], start: 1, end: 2 })
        expect(re2Find('none', '\\d')).toBeUndefined()
        expect(re2Find('v1', '\\d', 9)).toBeUndefined()
    })

    it('finds a match that overlaps the one before it', () => {
        expect(re2Find('2026.12.08', '\\d{2}\\.\\d{2}')?.groups[0]).toBe('26.12')
        expect(re2Find('2026.12.08', '\\d{2}\\.\\d{2}', 3)?.groups[0]).toBe('12.08')
    })

    it('finds nothing in input that makes a backtracking engine explode', () => {
        expect(re2Find('1'.repeat(5000), '(\\d+)(\\d+)(\\d+)(\\d+)x')).toBeUndefined()
    })

    it('lists the named groups RE2 compiles, not text that looks like one', () => {
        expect(re2GroupNames('v(?P<major>\\d+)\\.(?P<minor>\\d+)')).toEqual(['major', 'minor'])
        expect(re2GroupNames('v[(?P<major>]\\d+')).toEqual([])
    })
})

describe('re2Matches', () => {
    it('searches rather than matching the whole string', () => {
        expect(re2Matches('release/1.4', '[0-9]+\\.[0-9]+')).toBe(true)
        expect(re2Matches('main', '^release/')).toBe(false)
    })

    it.each([
        ['(?=a)', 'lookahead'],
        ['(a)\\1', 'backreference'],
        ['x'.repeat(513), 'too long']
    ])('rejects %s (%s)', (pattern) => {
        expect(() => re2Matches('a', pattern)).toThrowError(expect.objectContaining({ code: 'EXP-130' }))
    })
})

describe('timeOfDay', () => {
    it('formats HH:mm in the time zone, across DST', () => {
        expect(timeOfDay(new Date('2026-12-07T03:05:00Z'), 'Asia/Bangkok')).toBe('10:05')
        expect(timeOfDay(new Date('2026-12-07T00:00:00Z'), 'UTC')).toBe('00:00')
        expect(timeOfDay(new Date('2026-03-08T07:30:00Z'), 'America/New_York')).toBe('03:30')
        expect(timeOfDay(new Date('2026-03-08T06:30:00Z'), 'America/New_York')).toBe('01:30')
    })

    it('rejects unknown time zones', () => {
        expect(() => timeOfDay(new Date(0), 'Mars/Olympus')).toThrowError(
            expect.objectContaining({ code: 'EXP-404' })
        )
    })
})

describe('a published range that is refused now', () => {
    const found = (range: string) =>
        compileCel(`semverSatisfies(release.tag, "${range}")`, 'rule.when').issues[0]

    // Once read with numbers of any size, and no further than the first alternative that took 0.0.0.
    it.each([
        '>=99999999999999999999.0.0',
        '<99999999999999999999.0.0 || oops',
        '99999999999999999999.x || 1.x',
        '^9223372036854775808.1.0',
        '<=1.99999999999999999999'
    ])('is only warned of in a transfer: %s', (range) => {
        expect(found(range)).toMatchObject({ code: 'EXP-402', wasAllowed: true })
    })

    it.each([
        '99999999999999999999 || oops',
        '>=99999999999999999999.0.0 || ^x.y',
        '99999999999999999999 ||'
    ])('was never taken: %s', (range) => {
        expect(found(range)).toMatchObject({ code: 'EXP-402' })
        expect(found(range)).not.toHaveProperty('wasAllowed')
    })
})
