// SPDX-License-Identifier: Apache-2.0
// Grant extensions to CEL (.plan/07 §3.6) and the RE2-backed regex every pattern goes through (D-07.1).
// Pure functions only: no I/O, no clock, no randomness.

import { RE2JS } from 're2js'
import { ExpressionError } from './issues.ts'

export const MAX_PATTERN = 512
/** What the compiled patterns that are kept may come to, in instructions: about 100 MB at the worst. */
const MAX_KEPT = 500_000
const patterns = new Map<string, RE2JS>()
let kept = 0

/** Whether re2() has `pattern` compiled, and would not compile it again. */
export const isKept = (pattern: string) => patterns.has(pattern)

/** Linear-time regex (RE2). The JS RegExp engine backtracks, so it is never used on user patterns. */
export function re2(pattern: string): RE2JS {
    let compiled = patterns.get(pattern)

    if (compiled) {
        // The one used last goes last, so what an evaluation has compiled stays as long for it as in an
        // empty store, and it is charged the same whatever was compiled before.
        patterns.delete(pattern)
        patterns.set(pattern, compiled)
    } else {
        if (pattern.length > MAX_PATTERN) {
            throw new ExpressionError('EXP-130', `Regex is longer than ${MAX_PATTERN} characters`)
        }

        try {
            compiled = RE2JS.compile(pattern)
        } catch {
            throw new ExpressionError('EXP-130', `\`${pattern}\` is not a valid RE2 regex`)
        }

        kept += compiled.programSize()

        // The longest unused go first, for their number or for what they hold.
        for (const [old, held] of patterns) {
            if (patterns.size < 1000 && kept <= MAX_KEPT) break

            patterns.delete(old)
            kept -= held.programSize()
        }

        patterns.set(pattern, compiled)
    }

    return compiled
}

/** The whole of `value` matches `pattern`, as if it were anchored at both ends. */
export const re2FullMatch = (value: string, pattern: string) => re2(pattern).matcher(value).matches()

/** The named groups of the first match of `pattern` in `value`, or undefined when nothing matches. */
export function re2Groups(value: string, pattern: string): Record<string, string> | undefined {
    const compiled = re2(pattern)
    const matcher = compiled.matcher(value)

    if (!matcher.find()) {
        return undefined
    }

    return Object.fromEntries(
        Object.keys(compiled.namedGroups()).flatMap((name) => {
            const group = matcher.group(name)

            return group === null ? [] : [[name, group]]
        })
    )
}

export interface Re2Match {
    /** Index 0 is the whole match; a group that took no part is ''. */
    groups: string[]
    start: number
    end: number
}

/**
 * The first match of `pattern` in `value` that starts at `from` or later, or undefined. Searching again from
 * a match's start + 1 finds matches that overlap it. RE2 never backtracks, so one search costs at most a
 * pass over the rest of the value whatever the pattern.
 */
export function re2Find(value: string, pattern: string, from = 0): Re2Match | undefined {
    const matcher = re2(pattern).matcher(value)

    if (from > value.length || !matcher.find(from)) {
        return undefined
    }

    return {
        groups: Array.from({ length: matcher.groupCount() + 1 }, (_, index) => matcher.group(index) ?? ''),
        start: matcher.start(),
        end: matcher.end()
    }
}

/** The named groups `pattern` defines, as RE2 compiles it (not as its text looks). */
export const re2GroupNames = (pattern: string) => Object.keys(re2(pattern).namedGroups())

/** CEL `matches` is a search, not a full match. */
export const re2Matches = (value: string, pattern: string) => re2(pattern).matcher(value).find()

export function globToRe2(glob: string): string {
    let out = '^'

    for (let index = 0; index < glob.length; index += 1) {
        const char = glob[index] as string

        if (char === '*') {
            if (glob[index + 1] === '*' && glob[index + 2] === '/') {
                // `**/` also matches no directory at all, so `**/*.md` matches `README.md` (as minimatch does).
                out += '(?:.*/)?'
                index += 2
            } else if (glob[index + 1] === '*') {
                out += '.*'
                index += 1
            } else {
                out += '[^/]*'
            }
        } else if (char === '?') {
            out += '[^/]'
        } else if (char === '[') {
            const end = glob.indexOf(']', index + 1)

            if (end === -1) {
                throw new ExpressionError('EXP-403', `\`${glob}\` is not a valid glob`)
            }

            const body = glob.slice(index + 1, end).replace(/\\/g, '\\\\')
            out += `[${body.startsWith('!') ? `^${body.slice(1)}` : body}]`
            index = end
        } else {
            out += /[\\^$.|+(){}]/.test(char) ? `\\${char}` : char
        }
    }

    return `${out}$`
}

export const globMatches = (value: string, glob: string) => re2(globToRe2(glob)).matcher(value).matches()

// Strings. Every function whose output can outgrow its input is capped, because the static cost bound
// counts calls, not lengths (.plan/07 §7.2: result strings ≤ 64 KB).

export const MAX_STRING = 64 * 1024

const capped = (length: number) => {
    if (length > MAX_STRING) {
        throw new ExpressionError(
            'EXP-203',
            `Cost budget exceeded: a string would be longer than ${MAX_STRING} characters; build a shorter one`
        )
    }
}

/** CEL strings extension `replace`; an empty `from` inserts `to` around every code point, as cel-go does. */
export function replaceAll(value: string, from: string, to: string): string {
    const pieces = from === '' ? ['', ...value, ''] : value.split(from)

    capped(pieces.reduce((sum, piece) => sum + piece.length, 0) + (pieces.length - 1) * to.length)

    return pieces.join(to)
}

export function joinStrings(list: unknown[], separator = ''): string {
    if (!list.every((item) => typeof item === 'string')) {
        throw new ExpressionError('EXP-121', 'join() needs a list of strings')
    }

    capped(
        list.reduce<number>((sum, item) => sum + (item as string).length, 0) +
            Math.max(0, list.length - 1) * separator.length
    )

    return list.join(separator)
}

// SemVer 2.0 (.plan/07 §3.6)

export interface SemVer {
    major: bigint
    minor: bigint
    patch: bigint
    prerelease: string
    build: string
}

const SEMVER =
    /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/

/** The largest int. A part past it is no version: as a BigInt it would be a number without a bound. */
const MAX_PART = 2n ** 63n - 1n

const TOO_LARGE = `larger than ${MAX_PART}, the largest a version may have`

/** A part of a version, or undefined for one that is too large; its digits are counted before it is read. */
const part = (digits: string) =>
    digits.length <= 19 && BigInt(digits) <= MAX_PART ? BigInt(digits) : undefined

/** `range` with every number past the largest a version may have as that one. */
export const withinLargest = (range: string) =>
    range.replace(/[1-9]\d{18,}/g, (digits) => (part(digits) === undefined ? `${MAX_PART}` : digits))

export function semver(value: string): SemVer {
    // Trusted constant pattern, bounded input: JS RegExp is fine here.
    const match = SEMVER.exec(value.trim())
    const [major, minor, patch] = [1, 2, 3].map((at) => match && part(match[at] as string))

    if (!match) {
        throw new ExpressionError('EXP-401', `\`${value}\` is not a valid semantic version`)
    }

    if (typeof major !== 'bigint' || typeof minor !== 'bigint' || typeof patch !== 'bigint') {
        throw new ExpressionError('EXP-401', `\`${value}\` has a number ${TOO_LARGE}`)
    }

    return { major, minor, patch, prerelease: match[4] ?? '', build: match[5] ?? '' }
}

/** A prerelease in its identifiers, and whether each is a number, as far as that was asked. */
interface Identifiers {
    texts: string[]
    numbers: boolean[]
}

const prereleases = new WeakMap<SemVer, Identifiers>()

/** Read once for a version, however often it is compared: a range may have thousands of comparators. */
function identifiers(version: SemVer): Identifiers {
    let found = prereleases.get(version)

    if (!found) {
        found = { texts: version.prerelease.split('.'), numbers: [] }
        prereleases.set(version, found)
    }

    return found
}

const isNumber = ({ texts, numbers }: Identifiers, index: number) =>
    (numbers[index] ??= /^\d+$/.test(texts[index] as string))

function compareIdentifiers(left: Identifiers, right: Identifiers, index: number): number {
    const a = left.texts[index] as string
    const b = right.texts[index] as string

    if (a === b) return 0

    const numericA = isNumber(left, index)
    const numericB = isNumber(right, index)

    // Neither starts with a zero, so the longer number is the larger: no BigInt of any length is made.
    if (numericA && numericB) {
        return Math.sign(a.length - b.length) || (a < b ? -1 : 1)
    }

    if (numericA !== numericB) {
        return numericA ? -1 : 1
    }

    return a < b ? -1 : 1
}

export function compareSemver(left: SemVer, right: SemVer): number {
    for (const key of ['major', 'minor', 'patch'] as const) {
        if (left[key] !== right[key]) {
            return left[key] < right[key] ? -1 : 1
        }
    }

    if (left.prerelease === right.prerelease) {
        return 0
    }

    // A version without a prerelease ranks above any prerelease of it.
    if (!left.prerelease || !right.prerelease) {
        return left.prerelease ? -1 : 1
    }

    const a = identifiers(left)
    const b = identifiers(right)
    const shared = Math.min(a.texts.length, b.texts.length)

    for (let index = 0; index < shared; index += 1) {
        const result = compareIdentifiers(a, b, index)

        if (result !== 0) {
            return result
        }
    }

    // All that both have are the same: the one with fewer comes first.
    return Math.sign(a.texts.length - b.texts.length)
}

export const semverCompare = (a: string, b: string) => BigInt(compareSemver(semver(a), semver(b)))

interface Bounds {
    low?: SemVer
    lowInclusive: boolean
    high?: SemVer
    highInclusive: boolean
}

const at = (major: bigint, minor: bigint, patch: bigint): SemVer => ({
    major,
    minor,
    patch,
    prerelease: '',
    build: ''
})
const sameTuple = (a: SemVer, b: SemVer) => a.major === b.major && a.minor === b.minor && a.patch === b.patch

/**
 * npm-style range subset: ^, ~, x/*, partial versions, comparators, space = AND, || = OR. As in npm, a
 * prerelease version only satisfies a set that names a prerelease of the same major.minor.patch.
 */
export function semverSatisfies(value: string, range: string): boolean {
    const version = semver(value)
    const invalid = () => new ExpressionError('EXP-402', `\`${range}\` is not a valid version range`)

    const parse = (comparator: string): Bounds => {
        const [, op = '', rest = ''] = /^(\^|~|>=|<=|>|<|=)?(.+)$/.exec(comparator) ?? []
        const text = rest.replace(/^v/, '')
        const parts = text.split(/[-+]/)[0]?.split('.') ?? []

        if (parts.length > 3 || parts.some((each) => !/^(0|[1-9]\d*|x|X|\*)$/.test(each))) {
            throw invalid()
        }

        if (parts.some((each) => /^\d+$/.test(each) && part(each) === undefined)) {
            throw new ExpressionError('EXP-402', `\`${range}\` has a number ${TOO_LARGE}`)
        }

        const [major = null, minor = null, patch = null] = parts.map((each) =>
            /^\d+$/.test(each) ? BigInt(each) : null
        )
        const full = major !== null && minor !== null && patch !== null

        if (!full && /[-+]/.test(text)) {
            throw invalid()
        }
        let low: SemVer

        try {
            low = full ? semver(text) : at(major ?? 0n, minor ?? 0n, 0n)
        } catch {
            throw invalid()
        }

        if (major === null) {
            if (op !== '' && op !== '=' && op !== '>=' && op !== '<=') {
                throw invalid()
            }
            return { lowInclusive: true, highInclusive: true }
        }

        // The first version past the partial or caret/tilde range.
        const next = (level: 'major' | 'minor' | 'patch') =>
            level === 'major'
                ? at(major + 1n, 0n, 0n)
                : level === 'minor'
                  ? at(major, (minor ?? 0n) + 1n, 0n)
                  : at(major, minor ?? 0n, (patch ?? 0n) + 1n)
        const precision = minor === null ? 'major' : patch === null ? 'minor' : 'patch'

        switch (op) {
            case '^':
                return {
                    low,
                    lowInclusive: true,
                    high: next(
                        major > 0n || minor === null
                            ? 'major'
                            : minor > 0n || patch === null
                              ? 'minor'
                              : 'patch'
                    ),
                    highInclusive: false
                }
            case '~':
                return {
                    low,
                    lowInclusive: true,
                    high: next(minor === null ? 'major' : 'minor'),
                    highInclusive: false
                }
            case '>=':
                return { low, lowInclusive: true, highInclusive: false }
            case '>':
                return full
                    ? { low, lowInclusive: false, highInclusive: false }
                    : { low: next(precision), lowInclusive: true, highInclusive: false }
            case '<':
                return { high: low, highInclusive: false, lowInclusive: false }
            case '<=':
                return full
                    ? { high: low, highInclusive: true, lowInclusive: false }
                    : { high: next(precision), highInclusive: false, lowInclusive: false }
            default:
                return full
                    ? { low, lowInclusive: true, high: low, highInclusive: true }
                    : { low, lowInclusive: true, high: next(precision), highInclusive: false }
        }
    }

    const within = ({ low, lowInclusive, high, highInclusive }: Bounds) => {
        const fromLow = low ? compareSemver(version, low) : 1
        const fromHigh = high ? compareSemver(version, high) : -1
        return (lowInclusive ? fromLow >= 0 : fromLow > 0) && (highInclusive ? fromHigh <= 0 : fromHigh < 0)
    }

    const alternatives = range.split('||').map((part) => part.trim())

    if (alternatives.some((part) => part === '')) {
        throw invalid()
    }

    // All of them are read before any answers: one that is wrong is wrong for every version.
    const sets = alternatives.map((alternative) => alternative.split(/\s+/).map(parse))

    return sets.some((set) => {
        const prereleaseAllowed =
            version.prerelease === '' ||
            set.some((bounds) =>
                [bounds.low, bounds.high].some((bound) => bound?.prerelease && sameTuple(bound, version))
            )

        return prereleaseAllowed && set.every(within)
    })
}

export function timeOfDay(at: Date, timeZone: string): string {
    try {
        return new Intl.DateTimeFormat('en-GB', {
            timeZone,
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23'
        }).format(at)
    } catch {
        throw new ExpressionError('EXP-404', `Unknown time zone \`${timeZone}\``)
    }
}
