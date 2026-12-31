// SPDX-License-Identifier: Apache-2.0
// A release's version from its tag (.plan/03 §7.4, D-03.4) and the key it sorts by (.plan/10 §8.4).
// Pure: no I/O. Calver formats and user patterns go through RE2 (D-07.1); semver is a fixed pattern.

import {
    CALVER_ROLES,
    type CalverRole,
    type CalverToken,
    parseCalverFormat,
    type ReleaseType
} from '@grantgate/config-model'
import { compilingFreely, type Re2Match, re2Find, re2GroupNames, re2Groups } from '@grantgate/expression'
import { said, type Words } from '@grantgate/words'

/** The type's version settings cannot be used as they are: the announce reports the type, not a bug. */
export class VersionFormatError extends Error {
    override name = 'VersionFormatError'
    /** What names the message. */
    readonly words: Words

    constructor(message: string, words: Words) {
        super(message)
        this.words = words
    }
}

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

/**
 * `release.version` as a condition, a template and a field's default read it (07 §4.1): every path is there,
 * `prerelease` and `build` are joined as the tag writes them, and what the tag has none of is null.
 */
export const versionNamespace = (version: ReleaseVersion) => ({
    raw: version.raw,
    scheme: version.scheme,
    major: version.major ?? null,
    minor: version.minor ?? null,
    patch: version.patch ?? null,
    prerelease: version.prerelease.join('.') || null,
    build: version.build.join('.') || null
})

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

/** `start` is in the middle of a number: right after a digit, or after a dot that follows one (D-03.28). */
const insideNumber = (tag: string, start: number) =>
    /[0-9]/.test(tag[start - 1] ?? '') || (tag[start - 1] === '.' && /[0-9]/.test(tag[start - 2] ?? ''))

/** The version one SEMVER match at `start` reads, or undefined when it is not a valid one. */
function semverAt(tag: string, start: number): (ReleaseVersion & { end: number }) | undefined {
    SEMVER.lastIndex = start
    const match = SEMVER.exec(tag)

    if (!match) {
        return undefined
    }

    const [raw, major, minor, patch, prerelease, build] = match
    const numbers = [int(major), int(minor), int(patch)]
    const end = start + raw.length

    // SemVer has no leading zeros (`1.02.3`, `rc.01`), which would sort apart from their value;
    // version_sort writes a numeric identifier's length in two digits; a fourth number (`1.2.3.4`)
    // means this is not semver at all, rather than 1.2.3 with the rest dropped; and a `-` or `+` with
    // nothing after it (`1.2.3-`, `1.2.3-rc+`) is an empty prerelease or build, as `rc.` is.
    if (
        numbers.some((value) => value === undefined) ||
        [major, minor, patch].some((number) => /^0\d/.test(number as string)) ||
        parts(prerelease).some((identifier) => /^0\d+$/.test(identifier)) ||
        hasEmpty(parts(prerelease)) ||
        hasEmpty(parts(build)) ||
        parts(prerelease).some((identifier) => /^\d{100,}$/.test(identifier)) ||
        /^\.?[0-9]/.test(tag.slice(end)) ||
        /^[-+](?![0-9A-Za-z-])/.test(tag.slice(end))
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
        build: parts(build),
        end
    }
}

/**
 * The last valid semver in the tag that is not part of an earlier one: a prefix such as `mobile-v` does
 * not matter (D-03.4). Candidates start outside a number (not after a digit, or a dot after one: `app.1.2.3` reads 1.2.3); one that starts inside an
 * earlier valid version is its prerelease, not a version of its own (`1.0.0-for-2.3.4` is one version),
 * while an earlier candidate that is not valid hides nothing (`release-2026.12.08-1.2.3` reads 1.2.3).
 */
function semver(tag: string): ReleaseVersion | undefined {
    let found: (ReleaseVersion & { end: number }) | undefined

    for (let start = 0; start < tag.length; start += 1) {
        if ((found && start < found.end) || insideNumber(tag, start)) {
            continue
        }

        found = semverAt(tag, start) ?? found
    }

    if (!found) {
        return undefined
    }

    const { end: _end, ...version } = found

    return version
}

/** Digits a calver token reads, by role. */
function calver(tag: string, format: string): ReleaseVersion | undefined {
    const parsed = parseCalverFormat(format)

    if (!parsed.ok) {
        // Publish refuses such a format; one published before that rule cannot be read either.
        throw new VersionFormatError(`calverFormat ${parsed.message}`, parsed.words)
    }

    const tokens = parsed.parts.flatMap((part) => ('token' in part ? [part.token] : []))
    const pattern = parsed.parts
        .map((part) =>
            'token' in part ? `(${part.token.digits})` : part.literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        )
        .join('')
    // RE2, so no format can make the search explode (D-07.1). As for semver (D-03.28): the last valid match
    // that is not part of a longer number (`2026.12.081`, `12026.12.08`), does not start inside a dotted
    // number (`10.1` in `24.10.1`, `12.08` in `2026.12.08`), and does not start inside an earlier valid match.
    const digit = (index: number) => /[0-9]/.test(tag[index] ?? '')
    let found: ReleaseVersion | undefined
    let foundEnd = 0
    // Grant writes this pattern from the format, so it is no part of what a config comes to.
    const next = (from?: number) => compilingFreely(() => re2Find(tag, pattern, from))

    for (let at = next(); at; at = next(at.start + 1)) {
        const version =
            at.start >= foundEnd && !insideNumber(tag, at.start) && !digit(at.end) && calverOf(at, tokens)

        if (version) {
            found = version
            foundEnd = at.end
        }
    }

    return found
}

/** Days in a month; setUTCFullYear takes the year as given (Date.UTC reads 0–99 as 1900–1999). */
function daysIn(year: number, month: number): number {
    const date = new Date(0)

    date.setUTCFullYear(year, month, 0)
    return date.getUTCDate()
}

/** The version a calver match reads, or undefined when its month or day does not exist. */
function calverOf(found: Re2Match, tokens: readonly CalverToken[]): ReleaseVersion | undefined {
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
    if (day !== undefined && month !== undefined && day > daysIn(year ?? 2000, month)) {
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
        const { message, words } = said('release.version_group', {
            message: 'version pattern has no named group major or value, such as (?P<major>\\d+)'
        })

        throw new VersionFormatError(message, words)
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

/** What the named groups of a regex version pattern read from a tag; no other scheme has groups to name. */
export const versionCaptures = (tag: string, spec: VersionSpec) =>
    spec.scheme === 'regex' ? re2Groups(tag, spec.pattern) : undefined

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
