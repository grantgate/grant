// SPDX-License-Identifier: Apache-2.0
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
    })

    it.each(['v1.4', 'mobile', 'v1.2.x', `v${'9'.repeat(16)}.0.0`])('finds no semver in %s', (tag) => {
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

    it.each([
        ['a month that does not exist', '2026.13.01', 'YYYY.MM.DD'],
        ['a day that does not exist', '2026.12.32', 'YYYY.MM.DD'],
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

    it('needs a major or value group, and a match', () => {
        expect(parseVersion('r123', { scheme: 'regex', pattern: 'r(?P<other>\\d+)' })).toBeUndefined()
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
