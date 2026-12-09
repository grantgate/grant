// SPDX-License-Identifier: Apache-2.0
import { semverCompare } from '@grantgate/expression'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { parseVersion, type ReleaseVersion, versionSortKey } from './release-version.ts'

const semver = { scheme: 'semver' } as const
const at = new Date('2026-12-08T00:00:00Z')

describe('parseVersion: semver', () => {
    it('reads the last semver in the tag, whatever its prefix (D-03.4)', () => {
        expect(parseVersion('mobile-v1.4.2', semver)).toEqual({
            scheme: 'semver',
            raw: '1.4.2',
            major: 1,
            minor: 4,
            patch: 2,
            prerelease: [],
            build: []
        })
        expect(parseVersion('web-2.0.0-rc.1+build.7', semver)).toMatchObject({
            raw: '2.0.0-rc.1+build.7',
            prerelease: ['rc', '1'],
            build: ['build', '7']
        })
        // Two versions in one tag: the last one wins; `1.0.0-for-2.3.4` would be one semver with a prerelease.
        expect(parseVersion('app-1.0.0_2.3.4', semver)).toMatchObject({ major: 2, minor: 3, patch: 4 })
        expect(parseVersion('release-2026.12.08-1.2.3', semver)).toMatchObject({
            raw: '1.2.3',
            prerelease: []
        })
        expect(parseVersion('v11.2.3', semver)).toMatchObject({ major: 11 })
        expect(parseVersion('1.0.0-rc.1.2.3', semver)).toMatchObject({ raw: '1.0.0-rc.1.2.3' })
        // A version inside the prerelease of an earlier valid one is part of it.
        expect(parseVersion('app.1.2.3', semver)).toMatchObject({ raw: '1.2.3' })
        expect(parseVersion('1.0.0-for-2.3.4', semver)).toMatchObject({ raw: '1.0.0-for-2.3.4', major: 1 })
        expect(parseVersion('app-v1.4.0-node-20.11.1', semver)).toMatchObject({ major: 1, minor: 4 })
    })

    it.each([
        'v1.4',
        'mobile',
        'v1.2.x',
        `v${'9'.repeat(11)}.0.0`,
        `v1.0.0-rc.${'1'.repeat(100)}`,
        'v1.2.3-rc..1',
        'v1.2.3.4',
        'release-1.2.3.4-hotfix',
        'v1.02.3',
        'v1.2.3-rc.01',
        'v1.2.3-rc.',
        'v1.2.3+build..7',
        'v1.2.3-',
        'v1.2.3+',
        'v1.2.3-rc+',
        'v1.2.3-_x'
    ])('finds no semver in %s', (tag) => {
        expect(parseVersion(tag, semver)).toBeUndefined()
    })
})

describe('parseVersion: calver', () => {
    it('reads the format’s parts into major (year), minor and patch', () => {
        expect(
            parseVersion('release-2026.12.08', { scheme: 'calver', calverFormat: 'YYYY.MM.DD' })
        ).toMatchObject({
            raw: '2026.12.08',
            major: 2026,
            minor: 12,
            patch: 8
        })
        expect(parseVersion('v26.03.4', { scheme: 'calver', calverFormat: 'YY.0M.MICRO' })).toMatchObject({
            major: 2026,
            minor: 3,
            patch: 4
        })
        expect(
            parseVersion('2026.7.15', { scheme: 'calver', calverFormat: 'YYYY.MINOR.MICRO' })
        ).toMatchObject({
            minor: 7,
            patch: 15
        })
    })

    it('keeps every token, and sorts by year, month, day, MINOR, MICRO whatever their order in the format', () => {
        const at = (tag: string, calverFormat: string) =>
            versionSortKey(
                parseVersion(tag, { scheme: 'calver', calverFormat }) as ReleaseVersion,
                new Date(0)
            )

        // Two tokens that would both have been the patch: the day and MICRO.
        expect(
            parseVersion('2026.12.08.1', { scheme: 'calver', calverFormat: 'YYYY.0M.0D.MICRO' })
        ).toMatchObject({
            major: 2026,
            minor: 12,
            patch: 8,
            parts: [2026, 12, 8, 1]
        })
        expect(at('2026.12.09.0', 'YYYY.0M.0D.MICRO') > at('2026.12.08.1', 'YYYY.0M.0D.MICRO')).toBe(true)
        expect(at('2026.12.08.2', 'YYYY.0M.0D.MICRO') > at('2026.12.08.1', 'YYYY.0M.0D.MICRO')).toBe(true)
        expect(at('01.02.2027', 'DD.MM.YYYY') > at('31.12.2026', 'DD.MM.YYYY')).toBe(true)
        // Year 0000 is a leap year in the proleptic Gregorian calendar, not 1900.
        expect(parseVersion('0000.02.29', { scheme: 'calver', calverFormat: 'YYYY.0M.0D' })).toMatchObject({
            patch: 29
        })
        expect(parseVersion('2028.02.29', { scheme: 'calver', calverFormat: 'YYYY.0M.0D' })).toMatchObject({
            patch: 29
        })
        expect(parseVersion('02.29', { scheme: 'calver', calverFormat: 'MM.DD' })).toMatchObject({
            patch: 29
        })
        expect(parseVersion('20261208', { scheme: 'calver', calverFormat: 'YYYY0M0D' })).toMatchObject({
            parts: [2026, 12, 8]
        })
    })

    it('reads a long run of digits with RE2, finding no version in it', () => {
        expect(
            parseVersion(`v${'1'.repeat(250)}x`, { scheme: 'calver', calverFormat: 'MINOR.MICRO' })
        ).toBeUndefined()
    })

    it.each(['v2026.12.081', '12026.12.08'])('does not read a date out of a longer number: %s', (tag) => {
        expect(parseVersion(tag, { scheme: 'calver', calverFormat: 'YYYY.0M.0D' })).toBeUndefined()
    })

    it('reads no date out of the middle of a dotted number, and none inside an earlier date', () => {
        expect(parseVersion('2026.12.08', { scheme: 'calver', calverFormat: '0M.0D' })).toBeUndefined()
        expect(parseVersion('112.05.07', { scheme: 'calver', calverFormat: '0M.0D' })).toBeUndefined()
        expect(parseVersion('v24.10.1', { scheme: 'calver', calverFormat: 'YY.MM' })).toMatchObject({
            major: 2024,
            minor: 10
        })
        // Not the `10-11` that starts inside `24-10`, whatever separates the numbers.
        expect(parseVersion('v24-10-11', { scheme: 'calver', calverFormat: 'YY-MM' })).toMatchObject({
            major: 2024,
            minor: 10
        })
        expect(parseVersion('v26.12.08.15', { scheme: 'calver', calverFormat: 'YY.MM.DD' })).toMatchObject({
            parts: [2026, 12, 8]
        })
    })

    it('keeps a valid date when a later one in the tag does not exist', () => {
        expect(
            parseVersion('2026.12.08-x-2026.13.01', { scheme: 'calver', calverFormat: 'YYYY.0M.0D' })
        ).toMatchObject({ raw: '2026.12.08' })
    })

    it('takes the last date that stands on its own', () => {
        expect(
            parseVersion('2026.12.081-2026.12.09', { scheme: 'calver', calverFormat: 'YYYY.0M.0D' })
        ).toMatchObject({
            raw: '2026.12.09'
        })
    })

    it('throws for a format that cannot be read, so the release type can be named', () => {
        expect(() => parseVersion('1.2', { scheme: 'calver', calverFormat: 'MINORMICRO' })).toThrow(
            /calverFormat/
        )
    })

    it.each([
        ['a month that does not exist', '2026.13.01', 'YYYY.MM.DD'],
        ['a day that does not exist', '2026.12.32', 'YYYY.MM.DD'],
        ['the 31st of a 30-day month', '2026.04.31', 'YYYY.MM.DD'],
        ['the 29th of February outside a leap year', '2026.02.29', 'YYYY.MM.DD'],
        ['the 29th of February in year 1900', '1900.02.29', 'YYYY.MM.DD'],
        ['the 30th of February without a year', '02.30', 'MM.DD'],
        ['no match', 'nightly', 'YYYY.MM.DD'],
        ['a dot read as any character', '2026x12x08', 'YYYY.MM.DD']
    ])('refuses %s', (_, tag, calverFormat) => {
        expect(parseVersion(tag, { scheme: 'calver', calverFormat })).toBeUndefined()
    })
})

describe('parseVersion: regex and none', () => {
    it('takes named groups from an RE2 pattern', () => {
        expect(
            parseVersion('build-42-beta', {
                scheme: 'regex',
                pattern: 'build-(?P<major>\\d+)(?:-(?P<prerelease>\\w+))?'
            })
        ).toEqual({ scheme: 'regex', raw: 'build-42-beta', major: 42, prerelease: ['beta'], build: [] })
        expect(parseVersion('r123', { scheme: 'regex', pattern: 'r(?P<value>\\d+)' })).toMatchObject({
            raw: '123'
        })
    })

    it('needs a major or value group RE2 really compiles, and a match', () => {
        expect(() => parseVersion('r123', { scheme: 'regex', pattern: 'r(?P<other>\\d+)' })).toThrow(
            /named group/
        )
        expect(() => parseVersion('r123', { scheme: 'regex', pattern: 'r[(?P<major>]\\d+' })).toThrow(
            /named group/
        )
        expect(
            parseVersion('r1-x..y', { scheme: 'regex', pattern: 'r(?P<major>\\d+)-(?P<prerelease>.+)' })
        ).toBeUndefined()
        expect(parseVersion('x', { scheme: 'regex', pattern: 'r(?P<major>\\d+)' })).toBeUndefined()
    })

    it('takes any tag as is for none', () => {
        expect(parseVersion('whatever', { scheme: 'none' })).toEqual({
            scheme: 'none',
            raw: 'whatever',
            prerelease: [],
            build: []
        })
    })
})

describe('versionSortKey', () => {
    const key = (tag: string) => versionSortKey(parseVersion(tag, semver) as ReleaseVersion, at)

    it('matches the documented form (10 §8.4)', () => {
        expect(key('1.4.2')).toBe('s:0000000001.0000000004.0000000002~')
    })

    it('sorts by number, prereleases before their release, rc.2 before rc.10', () => {
        const tags = ['1.10.0', '1.9.0', '2.0.0', '2.0.0-rc.10', '2.0.0-rc.2', '2.0.0-alpha', '1.9.1']
        const sorted = [...tags].sort((a, b) => (key(a) < key(b) ? -1 : 1))

        expect(sorted).toEqual([
            '1.9.0',
            '1.9.1',
            '1.10.0',
            '2.0.0-alpha',
            '2.0.0-rc.2',
            '2.0.0-rc.10',
            '2.0.0'
        ])
    })

    it('orders prerelease identifiers as semver does (semver.org §11)', () => {
        const tags = [
            '1.0.0',
            '1.0.0-rc.1',
            '1.0.0-beta.11',
            '1.0.0-beta.2',
            '1.0.0-beta',
            '1.0.0-alpha-beta',
            '1.0.0-alpha.beta',
            '1.0.0-alpha.1',
            '1.0.0-alpha',
            '1.0.0-rc.9999999999',
            '1.0.0-rc.10000000000'
        ]

        expect([...tags].sort((a, b) => (key(a) < key(b) ? -1 : 1))).toEqual([
            '1.0.0-alpha',
            '1.0.0-alpha.1',
            '1.0.0-alpha.beta',
            '1.0.0-alpha-beta',
            '1.0.0-beta',
            '1.0.0-beta.2',
            '1.0.0-beta.11',
            '1.0.0-rc.1',
            '1.0.0-rc.9999999999',
            '1.0.0-rc.10000000000',
            '1.0.0'
        ])
    })

    it('agrees with semverCompare on any two versions', () => {
        const number = fc.oneof(fc.integer({ min: 0, max: 20 }), fc.integer({ min: 0, max: 9_999_999_999 }))
        const identifier = fc.oneof(
            number.map(String),
            fc.stringMatching(/^[0-9]?[A-Za-z-][0-9A-Za-z-]{0,6}$/)
        )
        const version = fc
            .tuple(number, number, number, fc.array(identifier, { maxLength: 4 }))
            .map(
                ([major, minor, patch, pre]) =>
                    `${major}.${minor}.${patch}${pre.length > 0 ? `-${pre.join('.')}` : ''}`
            )

        fc.assert(
            fc.property(version, version, (a, b) => {
                expect(parseVersion(a, semver)?.raw).toBe(a)
                const byKey = key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0

                expect(byKey).toBe(Number(semverCompare(a, b)))
            }),
            { numRuns: 2000 }
        )
    })

    it('sorts calver by its numbers and the rest by creation time', () => {
        expect(
            versionSortKey(
                parseVersion('2026.12.08', {
                    scheme: 'calver',
                    calverFormat: 'YYYY.MM.DD'
                }) as ReleaseVersion,
                at
            )
        ).toBe('c:0000002026.0000000012.0000000008')
        expect(versionSortKey(parseVersion('x', { scheme: 'none' }) as ReleaseVersion, at)).toBe(
            'r:2026-12-08T00:00:00.000Z'
        )
    })
})
