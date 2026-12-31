// SPDX-License-Identifier: Apache-2.0
// Primitive formats of the project config document (.plan/03 §3). Each check that has its own CFG code
// carries it in `params.cfg`, so issues can name the code without guessing from the message.

import { said, type Words } from '@grantgate/words'
import { z } from 'zod'
import { COLOR_TOKENS } from './enums.ts'

export const SLUG = /^[a-z][a-z0-9-]{0,39}$/
export const INPUT_KEY = /^[a-z][a-z0-9_]{0,39}$/
export const VAR_NAME = /^[A-Z][A-Z0-9_]{0,63}$/
export const DURATION = /^(?:\d+(?:ms|s|m|h|d))+$/
export const PLACEHOLDER = /^\$\{([A-Z][A-Z0-9_]*)\}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const ICON = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/** Slugs that the UI and routing use themselves (§3.3). */
export const RESERVED_SLUGS = ['grant', 'system', 'all', 'none'] as const
/** Keys that are refused anywhere in a document (§3.3, 13 §prototype pollution). */
export const FORBIDDEN_KEYS = ['__proto__', 'constructor', 'prototype'] as const
export const GRANT_CONTEXT = 'grant_context'

/** What a refinement says: the message, and what names it where Grant has an id for it. */
export const cfg = (code: string, { message, words }: { message: string; words: Words }) => ({
    message,
    params: { cfg: code, words }
})

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]/
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

/** Single-line text: trimmed, no control characters (§3.2). */
export const line = (max: number, min = 0) =>
    z
        .string()
        .trim()
        .min(min)
        .max(max)
        .refine(
            (value) => !CONTROL.test(value),
            cfg(
                'CFG-103',
                said('CFG-103.single_line', {
                    message: 'Expected single-line text without control characters'
                })
            )
        )

/** Multi-line text (`description`, `help`, card text): newlines and tabs allowed. */
export const text = (max: number) =>
    z
        .string()
        .trim()
        .max(max)
        .refine(
            (value) => !CONTROL_EXCEPT_NEWLINE.test(value),
            cfg('CFG-103', said('CFG-103.control', { message: 'Text contains control characters' }))
        )

export const slug = z.string().regex(SLUG)
/** A slug that names something the UI and routing also use: action, environment, channel. */
export const ownSlug = slug.refine(
    (value) => !(RESERVED_SLUGS as readonly string[]).includes(value),
    cfg(
        'CFG-114',
        said('CFG-114.reserved_id', {
            params: { ids: [...RESERVED_SLUGS] },
            message: `Reserved id; do not use ${RESERVED_SLUGS.join(', ')}`
        })
    )
)
export const inputKey = z
    .string()
    .regex(INPUT_KEY)
    .refine(
        (value) => value !== GRANT_CONTEXT,
        cfg('CFG-114', said('CFG-114.grant_context', { message: '`grant_context` is added by Grant itself' }))
    )
export const varName = z.string().regex(VAR_NAME)
export const label = line(60, 1)

const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }

/** Milliseconds of a Go-style duration (`1h30m`), or undefined if it is not one (D-03.2). */
export function parseDuration(value: string): number | undefined {
    if (!DURATION.test(value)) {
        return undefined
    }

    let total = 0

    for (const [, amount, unit] of value.matchAll(/(\d+)(ms|s|m|h|d)/g)) {
        total += Number(amount) * (UNIT_MS[unit as string] ?? 0)
    }

    return total
}

function durationRange(min: string, max: string | undefined) {
    const message = `Duration must be between ${min} and ${max ?? 'unlimited'}`

    return max === undefined
        ? said('CFG-108.least', { params: { min }, message })
        : said('CFG-108.range', { params: { min, max }, message })
}

export const duration = (min?: string, max?: string) => {
    const low = min ? (parseDuration(min) ?? 0) : 0
    const high = max ? (parseDuration(max) ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY

    return z
        .string()
        .regex(DURATION)
        .refine(
            (value) => {
                const ms = parseDuration(value) ?? -1
                return ms >= low && ms <= high
            },
            cfg('CFG-108', durationRange(min ?? '0s', max))
        )
}

const CRON_FIELDS: readonly [number, number, readonly string[]][] = [
    [0, 59, []],
    [0, 23, []],
    [1, 31, []],
    [1, 12, ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']],
    [0, 7, ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']]
]

const fieldNumber = (part: string, index: number) => {
    const [min, max, names] = CRON_FIELDS[index] as (typeof CRON_FIELDS)[number]
    const named = names.indexOf(part.toUpperCase())
    const parsed = named >= 0 ? named + (index === 3 ? 1 : 0) : /^\d+$/.test(part) ? Number(part) : Number.NaN
    return parsed >= min && parsed <= max ? parsed : undefined
}

/** Standard 5-field cron: lists, ranges, steps, `*`, and month/weekday names. */
export function isCron(value: string): boolean {
    const fields = value.trim().split(/\s+/)

    if (fields.length !== 5) {
        return false
    }

    return fields.every((field, index) => {
        return field.split(',').every((item) => {
            const [range = '', step] = item.split('/')

            if (step !== undefined && !/^[1-9]\d*$/.test(step)) {
                return false
            }

            if (range === '*') {
                return true
            }

            const [from = '', to] = range.split('-')
            const start = fieldNumber(from, index)
            const end = to === undefined ? start : fieldNumber(to, index)

            return start !== undefined && end !== undefined && start <= end
        })
    })
}

export interface CronMinute {
    minute: number
    hour: number
    day: number
    month: number
    /** 0 is Sunday (7 is accepted in the expression only). */
    weekday: number
}

function expandCronField(field: string, index: number): Set<number> | undefined {
    const [min, max] = CRON_FIELDS[index] as (typeof CRON_FIELDS)[number]
    const values = new Set<number>()
    for (const item of field.split(',')) {
        const [range = '', step = '1', ...extra] = item.split('/')
        if (extra.length || !/^[1-9]\d*$/.test(step)) return undefined
        // No field can take a second step once the stride exceeds its width.
        const stride = Math.min(Number(step), max - min + 1)
        const [from = '', to, ...trailing] = range.split('-')
        if (trailing.length || (range !== '*' && to === undefined && item.includes('/'))) return undefined
        const start = range === '*' ? min : fieldNumber(from, index)
        const end = range === '*' ? max : to === undefined ? start : fieldNumber(to, index)
        if (start === undefined || end === undefined || start > end) return undefined
        for (let n = start; n <= end; n += stride) values.add(index === 4 ? n % 7 : n)
    }
    return values
}

// February can have 29 days. Across Gregorian years every valid month/day can fall on any weekday.
const maxMonthDays = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

type CronDay = Pick<CronMinute, 'month' | 'day' | 'weekday'>

type CronMatcher = ((minute: CronMinute) => boolean) & {
    /** Latest matching minute of this local day at or before `through` (0–1439). */
    latestMinuteOfDay(day: CronDay, through: number): number | undefined
}

// Keep diagnostics and evaluation on the same grammar and Gregorian day rules.
export function analyzeCron(value: string): CronMatcher | 'syntax' | 'no_date' {
    const [min, hour, day, month, weekday, ...extra] = value.trim().split(/\s+/)
    if (!min || !hour || !day || !month || !weekday || extra.length) return 'syntax'
    // A wildcard mixed with explicit day values makes the day-field operator ambiguous.
    if ([day, weekday].some((field) => field.includes('*') && field.includes(','))) return 'syntax'
    const minutes = expandCronField(min, 0)
    const hours = expandCronField(hour, 1)
    const days = expandCronField(day, 2)
    const months = expandCronField(month, 3)
    const weekdays = expandCronField(weekday, 4)
    if (!minutes || !hours || !days || !months || !weekdays) return 'syntax'

    const restrictedDays = !day.startsWith('*') && !weekday.startsWith('*')
    // With OR, the weekday can match even when none of the selected days of the month exist.
    if (!restrictedDays && Math.min(...days) > Math.max(...[...months].map((n) => maxMonthDays[n - 1] ?? 0)))
        return 'no_date'
    const matchesDay = (at: CronDay) => {
        if (!months.has(at.month)) return false
        if (!Number.isInteger(at.day) || at.day < 1 || at.day > (maxMonthDays[at.month - 1] ?? 0))
            return false
        if (!Number.isInteger(at.weekday) || at.weekday < 0 || at.weekday > 6) return false
        const inMonth = days.has(at.day)
        const inWeek = weekdays.has(at.weekday)
        return restrictedDays ? inMonth || inWeek : inMonth && inWeek
    }
    const descending = (a: number, b: number) => b - a
    const sortedHours = [...hours].sort(descending)
    const sortedMinutes = [...minutes].sort(descending)
    return Object.assign((at: CronMinute) => minutes.has(at.minute) && hours.has(at.hour) && matchesDay(at), {
        latestMinuteOfDay(day: CronDay, through: number) {
            if (!Number.isInteger(through) || through < 0 || through >= 1440 || !matchesDay(day))
                return undefined
            for (const hour of sortedHours) {
                const minute = sortedMinutes.find((value) => hour * 60 + value <= through)
                if (minute !== undefined) return hour * 60 + minute
            }
            return undefined
        }
    })
}

/** Compile a cron expression to match projected local minutes, not absolute instants.
 * Invalid, ambiguous or impossible expressions return undefined; structural validation is unchanged.
 * If both day fields are restricted, either can match, as in Vixie cron. A field beginning with `*`
 * (including a stepped wildcard) is considered unrestricted for choosing the day-field operator.
 */
export function compileCron(value: string): CronMatcher | undefined {
    const result = analyzeCron(value)
    return typeof result === 'function' ? result : undefined
}

export const cron = z
    .string()
    .refine(
        isCron,
        cfg('CFG-109', said('CFG-109.cron', { message: 'Expected a 5-field cron such as `0 18 * * FRI`' }))
    )

/** IANA names only: offsets such as `GMT+7` are refused even where Intl would accept them. */
export function isTimeZone(value: string): boolean {
    if (value !== 'UTC' && !/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+$/.test(value)) {
        return false
    }

    try {
        new Intl.DateTimeFormat('en-US', { timeZone: value })
        return true
    } catch {
        return false
    }
}

export const timeZone = z
    .string()
    .refine(
        isTimeZone,
        cfg('CFG-110', said('CFG-110', { message: 'Expected an IANA time zone such as `Asia/Bangkok`' }))
    )

export const colorToken = z.string().refine(
    (value) => (COLOR_TOKENS as readonly string[]).includes(value),
    cfg(
        'CFG-111',
        said('CFG-111', {
            params: { colors: [...COLOR_TOKENS] },
            message: `Expected a color token: ${COLOR_TOKENS.join(', ')}`
        })
    )
)

/** Lucide icon names are kebab-case; the allowlist itself lives in @grantgate/ui and is checked at publish. */
export const iconName = z
    .string()
    .refine(
        (value) => ICON.test(value),
        cfg('CFG-112', said('CFG-112', { message: 'Expected an icon name such as `rocket`' }))
    )

/** An organization connection id, or a `${NAME}` placeholder in exports and templates (D-03.9). */
export const connectionRef = z
    .string()
    .refine(
        (value) => UUID.test(value) || PLACEHOLDER.test(value),
        cfg('CFG-103', said('CFG-103.connection_id', { message: 'Expected a connection id' }))
    )

export const email = z.email().toLowerCase()

/** A person by email, or a `${NAME}` placeholder in exports and templates (03 §21.2). */
export const userRef = z
    .string()
    .refine(
        (value) => PLACEHOLDER.test(value) || z.email().safeParse(value).success,
        cfg('CFG-103', said('CFG-103.email', { message: 'Expected an email address' }))
    )
    .transform((value) => (PLACEHOLDER.test(value) ? value : value.toLowerCase()))

/** CEL source; compiled and type-checked by @grantgate/expression in the publish pipeline. */
export const cel = z.string().max(2000)
/** `{{ }}` template; parsed and checked by @grantgate/expression in the publish pipeline. */
export const template = z.string().max(10_000)
/** RE2 pattern; compiled by @grantgate/expression in the publish pipeline (CFG-306). */
export const pattern = z.string().min(1).max(512)
export const glob = z.string().min(1).max(512)

export const rfc3339 = z.iso.datetime({ offset: true })
export const isoDate = z.iso.date()
export const BUSINESS_HOURS_START = /^(?:[01]\d|2[0-3]):[0-5]\d$/
export const BUSINESS_HOURS_END = /^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/
export const hhmm = z.string().regex(BUSINESS_HOURS_START)
