// SPDX-License-Identifier: Apache-2.0
// A release's version from its tag (.plan/03 §7.4, D-03.4) and the key it sorts by (.plan/10 §8.4).
// Pure: no I/O. User patterns go through RE2; the fixed semver and calver patterns are built here.

import type { ReleaseType } from '@grantgate/config-model'
import { re2Groups } from '@grantgate/expression'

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
}

const SEMVER = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?/g

/** A number that keeps its exact value: anything past 2^53 would sort wrong. */
const int = (text: string | undefined) => {
    if (text === undefined || !/^\d{1,15}$/.test(text)) {
        return undefined
    }

    return Number(text)
}

const parts = (text: string | undefined) => (text ? text.split('.').filter(Boolean) : [])

/** The last substring that looks like semver: a prefix such as `mobile-v` does not matter. */
function semver(tag: string): ReleaseVersion | undefined {
    const match = [...tag.matchAll(SEMVER)].at(-1)

    if (!match) {
        return undefined
    }

    const [raw, major, minor, patch, prerelease, build] = match
    const numbers = [int(major), int(minor), int(patch)]

    if (numbers.some((value) => value === undefined)) {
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

/** calverFormat tokens, longest first so `YYYY` is not read as two `YY`. */
const CALVER_TOKENS: Array<[string, string, 'major' | 'minor' | 'patch']> = [
    ['YYYY', '(\\d{4})', 'major'],
    ['MINOR', '(\\d+)', 'minor'],
    ['MICRO', '(\\d+)', 'patch'],
    ['YY', '(\\d{2})', 'major'],
    ['0M', '(\\d{2})', 'minor'],
    ['MM', '(\\d{1,2})', 'minor'],
    ['0D', '(\\d{2})', 'patch'],
    ['DD', '(\\d{1,2})', 'patch']
]

function calver(tag: string, format: string): ReleaseVersion | undefined {
    const roles: Array<{ part: 'major' | 'minor' | 'patch'; token: string }> = []
    let pattern = ''

    for (let i = 0; i < format.length; ) {
        const token = CALVER_TOKENS.find(([name]) => format.startsWith(name, i))

        if (token) {
            pattern += token[1]
            roles.push({ part: token[2], token: token[0] })
            i += token[0].length
        } else {
            pattern += (format[i] as string).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            i += 1
        }
    }

    const match = [...tag.matchAll(new RegExp(pattern, 'g'))].at(-1)

    if (!match) {
        return undefined
    }

    const version: ReleaseVersion = { scheme: 'calver', raw: match[0], prerelease: [], build: [] }

    for (const [index, { part, token }] of roles.entries()) {
        const value = int(match[index + 1])

        if (value === undefined) {
            return undefined
        }

        // Months and days must be real ones; `YY` is a year of this century.
        if ((token === 'MM' || token === '0M') && (value < 1 || value > 12)) {
            return undefined
        }

        if ((token === 'DD' || token === '0D') && (value < 1 || value > 31)) {
            return undefined
        }

        version[part] = token === 'YY' ? 2000 + value : value
    }

    return version
}

function regex(tag: string, pattern: string): ReleaseVersion | undefined {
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
    return version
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

/** Numeric identifiers padded, so `rc.10` sorts after `rc.2`. */
const prereleaseKey = (identifiers: readonly string[]) =>
    identifiers.map((part) => (/^\d+$/.test(part) ? part.padStart(10, '0') : part)).join('.')

/**
 * release.version_sort (.plan/10 §8.4): semver and calver by number, a stable release after its
 * prereleases (`~` sorts after every prerelease character); regex and none by when it was created.
 */
export function versionSortKey(version: ReleaseVersion, createdAt: Date): string {
    switch (version.scheme) {
        case 'semver':
            return `s:${pad(version.major)}.${pad(version.minor)}.${pad(version.patch)}${
                version.prerelease.length > 0 ? `-${prereleaseKey(version.prerelease)}` : '~'
            }`
        case 'calver':
            return `c:${pad(version.major)}.${pad(version.minor)}.${pad(version.patch)}`
        default:
            return `r:${createdAt.toISOString()}`
    }
}
