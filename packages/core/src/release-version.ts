// SPDX-License-Identifier: Apache-2.0
// A release's version from its tag (.plan/03 §7.4, D-03.4) and the key it sorts by (.plan/10 §8.4).
// Pure: no I/O. Calver formats and user patterns go through RE2 (D-07.1); semver is a fixed pattern.

import { CALVER_ROLES, type CalverRole, parseCalverFormat, type ReleaseType } from '@grantgate/config-model'
import { type Re2Match, re2Find, re2GroupNames, re2Groups } from '@grantgate/expression'

export type VersionSpec = ReleaseType['version']

/** release.version (.plan/10 §8.1). */
export interface ReleaseVersion {
    scheme: VersionSpec['scheme']
    raw: string
    major?: number
    minor?: number
    patch?: number
    prerelease: string[]
    build: string[]
    /** calver: every token's value, year, month, day, MINOR, MICRO in that order; what it sorts by. */
    parts?: number[]
}

const SEMVER = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?/y

/** A version number: at most 10 digits, the width version_sort pads to (10 §8.4). */
const int = (text: string | undefined) => {
    if (text === undefined || !/^\d{1,10}$/.test(text)) {
        return undefined
    }

    return Number(text)
}

/** Dot-separated identifiers; an empty one (`rc..1`, `rc.`) makes the whole version unreadable. */
const parts = (text: string | undefined) => (text === undefined || text === '' ? [] : text.split('.'))
const hasEmpty = (identifiers: readonly string[]) => identifiers.some((identifier) => identifier === '')

/** The last version in the tag that looks like semver: a prefix such as `mobile-v` does not matter. */
function semver(tag: string): ReleaseVersion | undefined {
    let match: RegExpExecArray | null = null

    // The semver that starts last, at a start no digit or dot comes before: in `release-2026.12.08-1.2.3`
    // that is 1.2.3, not 2026.12.8 with 1.2.3 read as its prerelease; in `1.0.0-rc.1.2.3` the whole tag.
    for (let start = tag.length - 1; start >= 0 && !match; start -= 1) {
        if (!/[0-9.]/.test(tag[start - 1] ?? '')) {
            SEMVER.lastIndex = start
            match = SEMVER.exec(tag)
        }
    }

    if (!match) {
        return undefined
    }

    const [raw, major, minor, patch, prerelease, build] = match
    const numbers = [int(major), int(minor), int(patch)]

    // SemVer has no leading zeros (`1.02.3`, `rc.01`), which would sort apart from their value; and
    // version_sort writes a numeric identifier's length in two digits.
    if (
        numbers.some((value) => value === undefined) ||
        [major, minor, patch].some((number) => /^0\d/.test(number as string)) ||
        parts(prerelease).some((identifier) => /^0\d+$/.test(identifier)) ||
        hasEmpty(parts(prerelease)) ||
        hasEmpty(parts(build)) ||
        parts(prerelease).some((identifier) => /^\d{100,}$/.test(identifier))
    ) {
        return undefined
    }

    return {
        scheme: 'semver',
        raw,
        major: numbers[0] as number,
        minor: numbers[1] as number,
        patch: numbers[2] as number,
        prerelease: parts(prerelease),
        build: parts(build)
    }
}

/** Digits a calver token reads, by role. */
function calver(tag: string, format: string): ReleaseVersion | undefined {
    const parsed = parseCalverFormat(format)

    if (!parsed.ok) {
        // Publish refuses such a format; one published before that rule cannot be read either.
        throw new Error(`calverFormat ${parsed.message}`)
    }

    const tokens = parsed.parts.flatMap((part) => ('token' in part ? [part.token] : []))
    const pattern = parsed.parts
        .map((part) =>
            'token' in part ? `(${part.token.digits})` : part.literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        )
        .join('')
    // RE2, so no format can make the search explode (D-07.1). The last match that is not part of a longer
    // number: `2026.12.081` and `12026.12.08` carry no YYYY.0M.0D date.
    const digit = (index: number) => /[0-9]/.test(tag[index] ?? '')
    let found: Re2Match | undefined

    // Every match, overlapping ones too (a rejected `26.12` must not hide `12.08` in `2026.12.08`).
    for (let at = re2Find(tag, pattern); at; at = re2Find(tag, pattern, at.start + 1)) {
        if (!digit(at.start - 1) && !digit(at.end)) {
            found = at
        }
    }

    if (!found) {
        return undefined
    }

    const match = found.groups

    const values = new Map<CalverRole, number>()

    for (const [index, token] of tokens.entries()) {
        const value = int(match[index + 1])

        // Months and days must be real ones; `YY` is a year of this century.
        if (
            value === undefined ||
            (token.role === 'month' && (value < 1 || value > 12)) ||
            (token.role === 'day' && (value < 1 || value > 31))
        ) {
            return undefined
        }

        values.set(token.role, token.name === 'YY' ? 2000 + value : value)
    }

    const [year, month, day] = [values.get('year'), values.get('month'), values.get('day')]

    // The day must exist in its month: 2026.02.31 is no date. Without a year, February may have 29.
    if (
        day !== undefined &&
        month !== undefined &&
        day > new Date(Date.UTC(year ?? 2000, month, 0)).getUTCDate()
    ) {
        return undefined
    }

    return {
        scheme: 'calver',
        raw: match[0] as string,
        major: values.get('year'),
        minor: values.get('month') ?? values.get('minor'),
        patch: values.get('day') ?? values.get('micro'),
        prerelease: [],
        build: [],
        parts: CALVER_ROLES.flatMap((role) => (values.has(role) ? [values.get(role) as number] : []))
    }
}

function regex(tag: string, pattern: string): ReleaseVersion | undefined {
    const names = re2GroupNames(pattern)

    if (!names.includes('major') && !names.includes('value')) {
        // Publish checks the text of the pattern; RE2 is the one that knows which groups it really has.
        throw new Error('version pattern has no named group major or value, such as (?P<major>\\d+)')
    }

    const groups = re2Groups(tag, pattern)

    if (!groups || (groups.major === undefined && groups.value === undefined)) {
        return undefined
    }

    const version: ReleaseVersion = { scheme: 'regex', raw: groups.value ?? tag, prerelease: [], build: [] }

    for (const part of ['major', 'minor', 'patch'] as const) {
        if (groups[part] !== undefined) {
            const value = int(groups[part])

            if (value === undefined) {
                return undefined
            }

            version[part] = value
        }
    }

    version.prerelease = parts(groups.prerelease)
    return hasEmpty(version.prerelease) ? undefined : version
}

/** The version in `tag`, or undefined when the tag does not carry one of this scheme. */
export function parseVersion(tag: string, spec: VersionSpec): ReleaseVersion | undefined {
    switch (spec.scheme) {
        case 'semver':
            return semver(tag)
        case 'calver':
            return calver(tag, spec.calverFormat)
        case 'regex':
            return regex(tag, spec.pattern)
        case 'none':
            return { scheme: 'none', raw: tag, prerelease: [], build: [] }
    }
}

const pad = (value: number | undefined) => String(value ?? 0).padStart(10, '0')

/**
 * Prerelease identifiers in semver precedence when compared byte by byte: `!` between identifiers sorts
 * before every identifier character, so `alpha.1` < `alpha-beta` and `alpha` < `alpha.1`; a numeric
 * identifier is `#`, its length in two digits, then its digits, so it sorts by value and before every
 * alphanumeric identifier.
 */
const prereleaseKey = (identifiers: readonly string[]) =>
    identifiers
        .map((part) => (/^\d+$/.test(part) ? `#${String(part.length).padStart(2, '0')}${part}` : part))
        .join('!')

/**
 * release.version_sort (.plan/10 §8.4), compared byte by byte (Postgres: COLLATE "C"): semver and calver
 * by number, a stable release after its prereleases (`~` sorts after every prerelease character); regex
 * and none by when it was created.
 */
export function versionSortKey(version: ReleaseVersion, createdAt: Date): string {
    switch (version.scheme) {
        case 'semver':
            return `s:${pad(version.major)}.${pad(version.minor)}.${pad(version.patch)}${
                version.prerelease.length > 0 ? `-${prereleaseKey(version.prerelease)}` : '~'
            }`
        case 'calver':
            return `c:${(version.parts ?? [version.major, version.minor, version.patch]).map(pad).join('.')}`
        default:
            return `r:${createdAt.toISOString()}`
    }
}
