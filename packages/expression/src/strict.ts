// SPDX-License-Identifier: Apache-2.0
// Where the library is looser than CEL, so that a guard could pass where it should refuse, Grant runs its
// own function (D-07.19): conversions that read what is not there, positions that split a character and clock
// fields that depend on the host's time zone. So are the text calls that may take longer than the budget counts
// for a call. What is refused here is an error of the expression, which every guard treats as a refusal. No
// message repeats a value.

import { said } from '@grantgate/words'
import type { Environment } from '@marcbachmann/cel-js'
import { charge, chargeSearching, MAX_ITEMS } from './cel-library.ts'
import { ExpressionError, type Written } from './issues.ts'

// ── Conversions ────────────────────────────────────────────────────────────────────────────────────

const WHOLE = /^[+-]?\d+$/
/** No sign: CEL reads none of a `uint`. */
const DIGITS = /^\d+$/
const MIN_INT = -(2n ** 63n)
const MAX_INT = 2n ** 63n - 1n
const MAX_UINT = 2n ** 64n - 1n
/** `nan` takes no sign. */
const DECIMAL = /^(?:[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|inf|infinity)|nan)$/i
/** Go's syntax, which CEL's `duration()` takes (07 §3): no days. */
const GO_DURATION = /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:ns|us|µs|ms|s|m|h))+$/
const DAYS = /(\d+(?:\.\d*)?|\.\d+)d/g
const PARTS = /(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|ms|s|m|h)/g
const SECONDS: Record<string, number> = { h: 3600, m: 60, s: 1, ms: 1e-3, us: 1e-6, µs: 1e-6, ns: 1e-9 }
/** An int of nanoseconds, as Go holds one. A far longer one added to a time gives a date nothing compares with. */
const MAX_SECONDS = 9_223_372_036
const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-](\d{2}):(\d{2}))$/
/** The first and the last instant the library takes. */
const FIRST_TIME = Date.parse('0001-01-01T00:00:00Z')
const LAST_TIME = Date.parse('9999-12-31T23:59:59.999Z')
/** The first double that an int cannot hold. */
const INT_LIMIT = 2 ** 63

/** The code the library's own reading of a value had. Of a text written out, cel.ts says EXP-121. */
const unreadable = (written: Written) => new ExpressionError('EXP-200', written)

const overflowed = (name: string) => {
    const message = `${name}() type error: integer overflow`

    return new ExpressionError('EXP-206', said('EXP-206.integer', { params: { name }, message }))
}

const outOfRange = (what: string) => {
    const message = `${what}: index out of range`

    return new ExpressionError('EXP-202', said('EXP-202.call', { params: { what }, message }))
}

/**
 * The number that `text` writes, if it is from `least` to `most`, without the zeros ahead of it: the library
 * reads no more than 20 characters.
 */
function within(text: string, least: bigint, most: bigint, name: string): string {
    const short = text.replace(/^([+-]?)0+(?=\d)/, '$1')
    // A longer one is out of range whatever it says, and is not read to find out.
    const number = short.length > 21 ? undefined : BigInt(short)

    if (number === undefined || number < least || number > most) {
        throw overflowed(name)
    }

    return String(number)
}

function intText(value: string): string {
    if (!WHOLE.test(value)) {
        throw unreadable(said('EXP-200.int', { message: 'int() needs a whole number, such as "42"' }))
    }

    return within(value, MIN_INT, MAX_INT, 'int')
}

function uintText(value: string): string {
    if (!DIGITS.test(value)) {
        const message = 'uint() needs a whole number that is not negative, such as "42"'

        throw unreadable(said('EXP-200.uint', { message }))
    }

    return within(value, 0n, MAX_UINT, 'uint')
}

/** CEL refuses what is below zero, where the library cut -0.5 to 0. */
function uintNumber(value: number): number {
    if (!(value >= 0 && value < 2 ** 64)) {
        const message = 'uint() type error: unsigned integer overflow'

        throw new ExpressionError('EXP-206', said('EXP-206.uint', { message }))
    }

    return value
}

function intNumber(value: number): number {
    if (!(value > -INT_LIMIT && value < INT_LIMIT)) {
        throw overflowed('int')
    }

    return value
}

function doubleText(value: string): string {
    if (!DECIMAL.test(value)) {
        throw unreadable(said('EXP-200.double', { message: 'double() needs a number, such as "1.5"' }))
    }

    if (!Number.isFinite(Number(value)) && /\d/.test(value)) {
        const message = 'double() type error: number out of range'

        throw new ExpressionError('EXP-206', said('EXP-206.double', { message }))
    }

    return value
}

/** Whether the calendar has this day: `Date` reads 30 February as 2 March. */
export function dayExists(year: number, month: number, day: number): boolean {
    const date = new Date(0)
    date.setUTCFullYear(year, month - 1, day)

    return date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

function timestampText(value: string): string {
    const found = TIMESTAMP.exec(value)
    const [, year, month, day, hour, minute, second, fraction = '', zone = '', zoneHour, zoneMinute] =
        found ?? []

    if (
        !found ||
        !dayExists(Number(year), Number(month), Number(day)) ||
        Number(hour) > 23 ||
        Number(minute) > 59 ||
        Number(second) > 59 ||
        Number(zoneHour ?? 0) > 23 ||
        Number(zoneMinute ?? 0) > 59
    ) {
        const message =
            'timestamp() needs a real date and time with Z or an offset, as "2026-01-31T09:00:00Z"'

        throw unreadable(said('EXP-200.timestamp', { message }))
    }

    // With the fraction a Date holds, as ECMAScript writes it: the library reads no more than 30 characters.
    const written = `${year}-${month}-${day}T${hour}:${minute}:${second}${fraction.slice(0, 4)}${zone.toUpperCase()}`
    const at = Date.parse(written)

    if (!(at >= FIRST_TIME && at <= LAST_TIME)) {
        const message = 'timestamp() takes a time in the years 1 to 9999'

        throw unreadable(said('EXP-200.years', { message }))
    }

    return written
}

function durationText(value: string): string {
    // The library reads it part by part.
    charge(value.length * 16)

    if (!GO_DURATION.test(value)) {
        const message = 'duration() needs units, such as "1h30m"; write days as hours'

        throw unreadable(said('EXP-200.duration', { message }))
    }

    let seconds = 0

    for (const [, count, unit] of value.matchAll(PARTS)) {
        seconds += Number(count) * (SECONDS[unit as string] as number)
    }

    if (seconds > MAX_SECONDS) {
        const message = 'duration() takes at most 2562047h'

        throw new ExpressionError('EXP-206', said('EXP-206.duration', { message }))
    }

    return value
}

/** A literal is checked when the expression is saved, where the message may say what to write instead. */
export function checkDurationLiteral(value: string): void {
    const inHours = value.replace(DAYS, (_, days: string) => `${Number(days) * 24}h`)

    if (inHours !== value && GO_DURATION.test(inHours)) {
        const message = `duration() does not take days: write \`${inHours}\` for \`${value}\``

        throw unreadable(said('EXP-200.days', { params: { hours: inHours, value }, message }))
    }

    durationText(value)
}

/**
 * The calls whose argument is checked on its way in: `int(x)` is compiled as `int(grant_int(x))`, so that
 * the library keeps its own checks of the types.
 */
export const CONVERSIONS = new Set(['int', 'uint', 'double', 'timestamp', 'duration'])

// ── Positions in code points, and what reading a text takes ─────────────────────────────────────────

const SURROGATE = /[\ud800-\udfff]/

/** The code point index of the UTF-16 offset `units`. */
function pointAt(text: string, units: number): number {
    if (units < 0 || !SURROGATE.test(text)) {
        return units
    }

    let points = 0

    for (let at = 0; at < units; at += (text.codePointAt(at) as number) > 0xffff ? 2 : 1) {
        points += 1
    }

    return points
}

/** The UTF-16 offset of the code point index `point`, which may be the end but not past it. */
function unitAt(text: string, point: number, what: string): number {
    let units = 0
    let left = point

    while (left > 0 && units < text.length) {
        units += (text.codePointAt(units) as number) > 0xffff ? 2 : 1
        left -= 1
    }

    if (left !== 0 || point < 0) {
        throw outOfRange(what)
    }

    return units
}

/** Where a search starts, as the library has it: inside the text, and anywhere for an empty search. */
function from(text: string, point: bigint, what: string): number {
    const units = unitAt(text, Number(point), what)

    if (units >= text.length) {
        throw outOfRange(what)
    }

    return units
}

function indexOf(text: string, search: string): bigint {
    chargeSearching(text, search)

    return BigInt(pointAt(text, text.indexOf(search)))
}

function indexFrom(text: string, search: string, start: bigint): bigint {
    if (search === '') return start

    chargeSearching(text, search)

    return BigInt(pointAt(text, text.indexOf(search, from(text, start, 'indexOf()'))))
}

/** The library's own, but for what a long needle takes. */
function contains(text: string, part: string): boolean {
    chargeSearching(text, part)

    return text.includes(part)
}

/** A search backwards takes up to the length of what is looked for at each character. */
const chargeBackwards = (text: string, search: string) => charge((text.length * (search.length + 1)) / 64)

const lastIndexOf = (text: string, search: string) => {
    chargeBackwards(text, search)

    return BigInt(pointAt(text, text.lastIndexOf(search)))
}

function lastIndexFrom(text: string, search: string, start: bigint): bigint {
    if (search === '') return start

    chargeBackwards(text, search)

    return BigInt(pointAt(text, text.lastIndexOf(search, from(text, start, 'lastIndexOf()'))))
}

const substring = (text: string, start: bigint) => text.slice(unitAt(text, Number(start), 'substring()'))

function substringTo(text: string, start: bigint, end: bigint): string {
    if (end < start) {
        throw outOfRange('substring()')
    }

    return text.slice(unitAt(text, Number(start), 'substring()'), unitAt(text, Number(end), 'substring()'))
}

/** A part is a text of its own, which takes memory whatever its length. */
function chargedParts(parts: string[], text: string): string[] {
    charge(8 * parts.length + (text.length >>> 1))

    return parts
}

/** An empty separator splits between code points; `limit` keeps the rest in the last part. */
function split(text: string, separator: string, limit = -1n): string[] {
    if (limit === 0n) return []

    // One part past what a list may hold is enough to refuse it, so no more than that are made.
    const most = limit < 0n || limit > MAX_ITEMS ? MAX_ITEMS + 1 : Number(limit)
    const parts: string[] = []
    let at = 0

    if (separator === '') {
        while (at < text.length) {
            const one = (text.codePointAt(at) as number) > 0xffff ? 2 : 1
            const next = parts.length < most - 1 ? at + one : text.length

            parts.push(text.slice(at, next))
            at = next
        }

        return chargedParts(parts, text)
    }

    chargeSearching(text, separator)

    while (parts.length < most - 1) {
        const found = text.indexOf(separator, at)

        if (found === -1) break

        parts.push(text.slice(at, found))
        at = found + separator.length
    }

    parts.push(text.slice(at))

    return chargedParts(parts, text)
}

const PAST_ASCII = /[\u0080-\uffff]/

/** Only ASCII letters change: `ı` does not become `I`. */
function changeAscii(text: string, letters: RegExp, change: (found: string) => string): string {
    // Text of ASCII alone changes in one go.
    if (!PAST_ASCII.test(text)) return change(text)

    // Of other text every run of letters is put back by itself, and is paid for as it is reached.
    return text.replace(letters, (found) => {
        charge(8)

        return change(found)
    })
}

// ── Clock fields ───────────────────────────────────────────────────────────────────────────────────

const formats = new Map<string, Intl.DateTimeFormat>()

function formatFor(zone: string): Intl.DateTimeFormat {
    let format = formats.get(zone)

    if (!format) {
        try {
            format = new Intl.DateTimeFormat('en-US', {
                timeZone: zone,
                hourCycle: 'h23',
                year: 'numeric',
                month: 'numeric',
                day: 'numeric',
                hour: 'numeric',
                minute: 'numeric',
                second: 'numeric'
            })
        } catch {
            const message = `Unknown time zone \`${zone}\``

            throw new ExpressionError('EXP-404', said('EXP-404', { params: { zone }, message }))
        }

        if (formats.size >= 100) {
            formats.delete(formats.keys().next().value as string)
        }

        formats.set(zone, format)
    }

    return format
}

/** What a clock in `zone` shows at `at`, as the UTC fields of the date returned: the host's zone plays no part. */
export function wallClock(at: Date, zone: string): Date {
    // The host's zone database is read for each.
    charge(1000)

    const shown = Object.fromEntries(
        formatFor(zone)
            .formatToParts(at)
            .map((part) => [part.type, part.value])
    )
    const wall = new Date(at.getUTCMilliseconds())

    wall.setUTCFullYear(Number(shown.year), Number(shown.month) - 1, Number(shown.day))
    wall.setUTCHours(Number(shown.hour), Number(shown.minute), Number(shown.second))

    return wall
}

const dayOfYear = (wall: Date) => {
    const first = new Date(wall)
    first.setUTCMonth(0, 1)

    return Math.round((wall.getTime() - first.getTime()) / 86_400_000)
}

const FIELDS: Record<string, (wall: Date) => number> = {
    getDate: (wall) => wall.getUTCDate(),
    getDayOfMonth: (wall) => wall.getUTCDate() - 1,
    getDayOfWeek: (wall) => wall.getUTCDay(),
    getDayOfYear: dayOfYear,
    getFullYear: (wall) => wall.getUTCFullYear(),
    getHours: (wall) => wall.getUTCHours(),
    getMilliseconds: (wall) => wall.getUTCMilliseconds(),
    getMinutes: (wall) => wall.getUTCMinutes(),
    getMonth: (wall) => wall.getUTCMonth(),
    getSeconds: (wall) => wall.getUTCSeconds()
}

// ── Which methods are compiled as which ────────────────────────────────────────────────────────────

const TEXT_CALLS = ['contains', 'indexOf', 'lastIndexOf', 'substring', 'split', 'lowerAscii', 'upperAscii']

/**
 * What a method call is compiled as, or undefined for the library's own. A time field is Grant's where it
 * reads a zone: with none it is UTC, and a duration's fields go by the same names.
 */
export function ownMethod(name: string, args: number): string | undefined {
    const zoned = Object.hasOwn(FIELDS, name) && (args === 1 || name === 'getDayOfYear')

    return zoned || TEXT_CALLS.includes(name) ? `grant_${name}` : undefined
}

/** Every call named here is compiled as `grant_` and its name. */
export const STRICT_NAMES = [...new Set([...CONVERSIONS, ...TEXT_CALLS, ...Object.keys(FIELDS)])]

/** The arguments checked when a literal is saved: which one, and what it must pass. */
export const LITERALS: [name: string, index: number, check: (value: string) => unknown][] = [
    ['int', 0, intText],
    ['uint', 0, uintText],
    ['double', 0, doubleText],
    ['timestamp', 0, timestampText],
    ['duration', 0, checkDurationLiteral],
    ...Object.keys(FIELDS).map((name): [string, number, (zone: string) => unknown] => [name, 1, formatFor])
]

export function registerStrict(environment: Environment): Environment {
    const stamp = 'google.protobuf.Timestamp'

    // Every one returns dyn: the library binds the conversion by the type it is told, and takes the first of
    // several for a value it cannot tell. A number that needs no check is passed on as it is.
    const asItIs = 'int(int) uint(int) uint(uint) double(int) double(uint) double(double) timestamp(int)'
    for (const of of asItIs.split(' ')) {
        environment.registerFunction(`grant_${of}: dyn`, (value: unknown) => value)
    }

    environment
        .registerFunction('grant_int(string): dyn', intText)
        .registerFunction('grant_int(double): dyn', intNumber)
        .registerFunction('grant_uint(string): dyn', uintText)
        .registerFunction('grant_uint(double): dyn', uintNumber)
        .registerFunction('grant_double(string): dyn', doubleText)
        .registerFunction('grant_timestamp(string): dyn', timestampText)
        .registerFunction('grant_duration(string): dyn', durationText)
        .registerFunction('string.grant_contains(string): bool', contains)
        .registerFunction('string.grant_indexOf(string): int', indexOf)
        .registerFunction('string.grant_indexOf(string, int): int', indexFrom)
        .registerFunction('string.grant_lastIndexOf(string): int', lastIndexOf)
        .registerFunction('string.grant_lastIndexOf(string, int): int', lastIndexFrom)
        .registerFunction('string.grant_substring(int): string', substring)
        .registerFunction('string.grant_substring(int, int): string', substringTo)
        .registerFunction('string.grant_split(string): list<string>', (text: string, by: string) =>
            split(text, by)
        )
        .registerFunction('string.grant_split(string, int): list<string>', split)
        .registerFunction('string.grant_lowerAscii(): string', (text: string) =>
            changeAscii(text, /[A-Z]+/g, (letters) => letters.toLowerCase())
        )
        .registerFunction('string.grant_upperAscii(): string', (text: string) =>
            changeAscii(text, /[a-z]+/g, (letters) => letters.toUpperCase())
        )
        .registerFunction(`${stamp}.grant_getDayOfYear(): int`, (at: Date) => BigInt(dayOfYear(at)))

    for (const [name, field] of Object.entries(FIELDS)) {
        environment.registerFunction(`${stamp}.grant_${name}(string): int`, (at: Date, zone: string) =>
            BigInt(field(wallClock(at, zone)))
        )
    }

    return environment
}
