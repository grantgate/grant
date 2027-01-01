// SPDX-License-Identifier: Apache-2.0
// `{{ path | filter }}` templates (.plan/07 §11–§12). Paths and a fixed set of filters only: no
// expressions, operators, conditionals or loops (D-07.5). The parser is hand-written for the grammar
// in §11.1, and render() always parses and checks first, so no caller can skip the policy checks.

import { said } from '@grantgate/words'
import { allows, type ContextId, STRICT_CONTEXTS } from './contexts.ts'
import { type Issue, issue, type Written } from './issues.ts'
import { dayExists } from './strict.ts'

export const TEMPLATE_LIMITS = {
    sourceChars: 10_000,
    interpolations: 200,
    filters: 5,
    /** Rendered size per target, in UTF-16 code units of the serialized value. */
    rendered: {
        inputs: 64 * 1024,
        variables: 64 * 1024,
        'body-json': 256 * 1024,
        'body-form': 256 * 1024,
        header: 8 * 1024,
        url: 8 * 1024,
        text: 64 * 1024
    }
} as const

export type Target = keyof typeof TEMPLATE_LIMITS.rendered

type Literal = string | number | boolean | null
type Segment = string | number

export interface Filter {
    name: FilterName
    args: Literal[]
}

export type TemplatePart =
    | { kind: 'text'; value: string }
    | { kind: 'interpolation'; path: Segment[]; filters: Filter[]; range: { start: number; end: number } }

export interface TemplateAst {
    parts: TemplatePart[]
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

// ── Secrets ────────────────────────────────────────────────────────────────────────────────────────

/** A reference to a secret by name. The value is resolved by the executor sink, never here (§12). */
export class SecretRef {
    readonly name: string

    constructor(name: string) {
        this.name = name
    }

    toString() {
        return '••••'
    }

    toJSON() {
        return '••••'
    }
}

/** A string mixing literal text and secret references, such as `Bearer {{ secrets.TOKEN }}`. */
export class SecretString {
    readonly parts: readonly (string | SecretRef)[]

    constructor(parts: readonly (string | SecretRef)[]) {
        this.parts = parts
    }

    toString() {
        return this.parts.map(String).join('')
    }

    toJSON() {
        return this.toString()
    }
}

export const isSecret = (value: unknown): value is SecretRef | SecretString =>
    value instanceof SecretRef || value instanceof SecretString

// ── Parser ─────────────────────────────────────────────────────────────────────────────────────────

const FILTERS = {
    default: [1, 1],
    lower: [0, 0],
    upper: [0, 0],
    trim: [0, 0],
    truncate: [1, 2],
    join: [0, 1],
    slice: [1, 2],
    json: [0, 0],
    date: [0, 2]
} as const satisfies Record<string, readonly [number, number]>

export type FilterName = keyof typeof FILTERS

const isFilter = (name: string): name is FilterName => Object.hasOwn(FILTERS, name)

class ParseError extends Error {
    readonly issue: Issue

    constructor(code: string, written: Written, start: number, end: number) {
        const found = issue(code, written, { start, end })

        super(found.message)
        this.issue = found
    }
}

const IDENT_START = /[A-Za-z_]/
const IDENT_PART = /[A-Za-z0-9_-]/

/** Parses one `{{ … }}` body, from just after `{{` to just before `}}`. */
class InterpolationParser {
    private pos: number
    private readonly source: string
    private readonly start: number
    private readonly end: number

    constructor(source: string, start: number, end: number) {
        this.source = source
        this.pos = start
        this.start = start - 2
        this.end = end + 2
    }

    parse(): TemplatePart {
        this.ws()

        if (this.pos >= this.inner()) {
            this.fail(
                'TPL-101',
                said('TPL-101', { message: 'Empty interpolation: write a path such as {{ release.tag }}' })
            )
        }

        const path = this.path()
        const filters: Filter[] = []

        this.ws()

        while (this.peek() === '|') {
            this.pos++
            this.ws()
            filters.push(this.filter())
            this.ws()
        }

        if (this.pos < this.inner()) {
            const found = this.peek() as string

            this.fail(
                'TPL-102',
                said('TPL-102.character', {
                    params: { found },
                    message: `Invalid path: unexpected \`${found}\`; only paths and | filters are allowed`
                })
            )
        }

        if (filters.length > TEMPLATE_LIMITS.filters) {
            const max = TEMPLATE_LIMITS.filters

            this.fail(
                'TPL-104',
                said('TPL-104.filters', {
                    params: { max },
                    message: `More than ${max} filters in one interpolation`
                })
            )
        }

        return { kind: 'interpolation', path, filters, range: { start: this.start, end: this.end } }
    }

    private inner() {
        return this.end - 2
    }

    private peek() {
        return this.pos < this.inner() ? this.source[this.pos] : undefined
    }

    private fail(code: string, written: Written): never {
        throw new ParseError(code, written, this.start, this.end)
    }

    private ws() {
        while (this.peek() === ' ' || this.peek() === '\t') {
            this.pos++
        }
    }

    private ident(what: 'path' | 'filter'): string {
        const from = this.pos

        if (!IDENT_START.test(this.peek() ?? '')) {
            const at = this.source.slice(from, this.inner())
            const message = `Invalid ${what}: expected a name at \`${at || 'end'}\``
            const code = what === 'filter' ? 'TPL-103' : 'TPL-102'

            // `end` is no text of the template's: where nothing is left, it has words of its own.
            this.fail(
                code,
                at ? said(`${code}.name`, { params: { at }, message }) : said(`${code}.name_end`, { message })
            )
        }

        while (IDENT_PART.test(this.peek() ?? '')) {
            this.pos++
        }

        return this.source.slice(from, this.pos)
    }

    private key(name: string): string {
        if (FORBIDDEN_KEYS.has(name)) {
            this.fail(
                'TPL-102',
                said('TPL-102.key', {
                    params: { name },
                    message: `Invalid path: \`${name}\` cannot be used as a key`
                })
            )
        }

        return name
    }

    private path(): Segment[] {
        const segments: Segment[] = [this.key(this.ident('path'))]

        for (;;) {
            const next = this.peek()

            if (next === '.') {
                this.pos++
                segments.push(this.key(this.ident('path')))
            } else if (next === '[') {
                this.pos++
                const quote = this.peek()

                if (quote === '"' || quote === "'") {
                    segments.push(this.key(this.quoted()))
                } else {
                    const from = this.pos
                    while (/[0-9]/.test(this.peek() ?? '')) {
                        this.pos++
                    }
                    if (from === this.pos) {
                        const message = 'Invalid path: an index must be a whole number or a quoted key'

                        this.fail('TPL-102', said('TPL-102.index', { message }))
                    }
                    segments.push(Number(this.source.slice(from, this.pos)))
                }

                if (this.peek() !== ']') {
                    this.fail('TPL-102', said('TPL-102.bracket', { message: 'Invalid path: missing `]`' }))
                }
                this.pos++
            } else {
                return segments
            }
        }
    }

    private quoted(): string {
        const quote = this.source[this.pos]
        // Joined at the end, as the text between interpolations is.
        const value: string[] = []

        this.pos++

        while (this.pos < this.inner()) {
            const char = this.source[this.pos]

            if (char === '\\' && this.source[this.pos + 1] === quote) {
                value.push(quote as string)
                this.pos += 2
            } else if (char === quote) {
                this.pos++
                return value.join('')
            } else {
                value.push(char as string)
                this.pos++
            }
        }

        // Not reached through parseTemplate, which finds the `}}` outside the quotes: it has no words.
        return this.fail('TPL-102', 'Unterminated quoted string')
    }

    private literal(): Literal {
        const next = this.peek()

        if (next === '"' || next === "'") {
            return this.quoted()
        }

        const number = /^-?[0-9]+(\.[0-9]+)?/.exec(this.source.slice(this.pos, this.inner()))

        if (number) {
            this.pos += number[0].length
            return Number(number[0])
        }

        for (const [word, value] of [
            ['true', true],
            ['false', false],
            ['null', null]
        ] as const) {
            if (
                this.source.startsWith(word, this.pos) &&
                !IDENT_PART.test(this.source[this.pos + word.length] ?? '')
            ) {
                this.pos += word.length
                return value
            }
        }

        const message = 'Filter arguments must be quoted strings, numbers, true, false or null'

        return this.fail('TPL-104', said('TPL-104.argument', { message }))
    }

    private filter(): Filter {
        const name = this.ident('filter')

        if (!isFilter(name)) {
            const filters = Object.keys(FILTERS)

            this.fail(
                'TPL-103',
                said('TPL-103.unknown', {
                    params: { name, filters },
                    message: `Unknown filter \`${name}\`; use one of ${filters.join(', ')}`
                })
            )
        }

        const args: Literal[] = []

        this.ws()

        if (this.peek() === '(') {
            this.pos++
            this.ws()

            if (this.peek() !== ')') {
                args.push(this.literal())
                this.ws()

                while (this.peek() === ',') {
                    this.pos++
                    this.ws()
                    args.push(this.literal())
                    this.ws()
                }
            }

            if (this.peek() !== ')') {
                this.fail(
                    'TPL-104',
                    said('TPL-104.paren', {
                        params: { name },
                        message: `Filter \`${name}\` is missing \`)\``
                    })
                )
            }
            this.pos++
        }

        const [min, max] = FILTERS[name]

        if (args.length < min || args.length > max) {
            const got = args.length
            const takes = min === max ? min : `${min} to ${max}`

            this.fail(
                'TPL-104',
                said('TPL-104.arguments', {
                    params: { name, min, max, got, same: min === max ? 'yes' : 'no' },
                    message: `Filter \`${name}\` takes ${takes} argument(s), got ${got}`
                })
            )
        }

        return { name, args }
    }
}

/** Where `braces` first stand from `from` on, skipping any inside quoted filter arguments. */
function unquoted(source: string, braces: '{{' | '}}', from: number, to = source.length): number {
    let quote: string | undefined

    for (let index = from; index < to; index++) {
        const char = source[index]

        if (quote) {
            if (char === '\\' && source[index + 1] === quote) {
                index++
            } else if (char === quote) {
                quote = undefined
            }
        } else if (char === '"' || char === "'") {
            quote = char
        } else if (char === braces[0] && source[index + 1] === braces[1]) {
            return index
        }
    }

    return -1
}

/** The `}}` that ends an interpolation. */
const findClose = (source: string, from: number) => unquoted(source, '}}', from)

/**
 * The `{{ … }}` that a cursor at `at` is inside of, read as the parser reads them, in a text that may be half
 * typed: `end` is past its `}}`, and absent where it has none before the next `{{` or the end of the text.
 */
export function interpolationAt(source: string, at: number): { start: number; end?: number } | undefined {
    let pos = 0

    while (pos < at && pos < source.length) {
        if (source.startsWith('\\{{', pos)) pos += 3
        else if (!source.startsWith('{{', pos)) pos++
        else {
            const close = findClose(source, pos + 2)
            const next = unquoted(source, '{{', pos + 2, close === -1 ? source.length : close)

            if (next !== -1 && at > next) pos = next
            else if (next !== -1 || close === -1) return { start: pos }
            else if (at < close + 2) return { start: pos, end: close + 2 }
            else pos = close + 2
        }
    }

    return undefined
}

const parseCache = new Map<string, { ast?: TemplateAst; issues: Issue[] }>()

export function parseTemplate(source: string): { ast?: TemplateAst; issues: Issue[] } {
    // What is too long to be read is not worth keeping either, and its key would be as long.
    if (source.length > TEMPLATE_LIMITS.sourceChars) return parseUncached(source)

    const hit = parseCache.get(source)

    if (hit) {
        return hit
    }

    const result = parseUncached(source)

    if (parseCache.size >= 1000) {
        parseCache.delete(parseCache.keys().next().value as string)
    }

    parseCache.set(source, result)

    return result
}

function parseUncached(source: string): { ast?: TemplateAst; issues: Issue[] } {
    if (source.length > TEMPLATE_LIMITS.sourceChars) {
        const max = TEMPLATE_LIMITS.sourceChars
        const message = `Template is longer than ${max} characters`

        return { issues: [issue('TPL-132', said('TPL-132.long', { params: { max }, message }))] }
    }

    const parts: TemplatePart[] = []
    // In pieces, and joined into one: a string that is put together a character at a time is kept as that many.
    let text: string[] = []
    let pos = 0
    let interpolations = 0

    try {
        while (pos < source.length) {
            if (source.startsWith('\\{{', pos)) {
                text.push('{{')
                pos += 3
            } else if (source.startsWith('{{', pos)) {
                const close = findClose(source, pos + 2)

                if (close === -1) {
                    throw new ParseError(
                        'TPL-100',
                        said('TPL-100', {
                            message: 'Unclosed `{{`: add `}}`, or write `\\{{` for literal braces'
                        }),
                        pos,
                        source.length
                    )
                }

                if (++interpolations > TEMPLATE_LIMITS.interpolations) {
                    throw new ParseError(
                        'TPL-140',
                        said('TPL-140', {
                            params: { max: TEMPLATE_LIMITS.interpolations },
                            message: `More than ${TEMPLATE_LIMITS.interpolations} interpolations in one value`
                        }),
                        pos,
                        close + 2
                    )
                }

                if (text.length > 0) {
                    parts.push({ kind: 'text', value: text.join('') })
                    text = []
                }

                parts.push(new InterpolationParser(source, pos + 2, close).parse())
                pos = close + 2
            } else {
                text.push(source[pos] as string)
                pos++
            }
        }
    } catch (error) {
        if (error instanceof ParseError) {
            return { issues: [error.issue] }
        }
        throw error
    }

    if (text.length > 0) {
        parts.push({ kind: 'text', value: text.join('') })
    }

    return { ast: { parts }, issues: [] }
}

// ── Checks ─────────────────────────────────────────────────────────────────────────────────────────

export interface FieldPolicy {
    /** Only the http.request header and auth fields may reference secrets (D-18). */
    secrets?: boolean
}

export function checkTemplate(
    ast: TemplateAst,
    context: ContextId,
    target: Target,
    field: FieldPolicy = {}
): Issue[] {
    const issues: Issue[] = []

    for (const part of ast.parts) {
        if (part.kind === 'text') {
            continue
        }

        const [namespace] = part.path

        if (namespace === 'secrets') {
            if (!field.secrets || !allows(context, 'secrets')) {
                issues.push(
                    issue(
                        'TPL-120',
                        said('TPL-120', {
                            message:
                                'Secrets cannot be used here; reference them only in HTTP headers, auth.secret and auth.username'
                        }),
                        part.range
                    )
                )
            } else if (part.path.length !== 2 || typeof part.path[1] !== 'string') {
                const message = 'Invalid path: write a secret as secrets.NAME'

                issues.push(issue('TPL-102', said('TPL-102.secret', { message }), part.range))
            } else if (part.filters.length > 0) {
                const message = 'Filters cannot be applied to a secret'

                issues.push(issue('TPL-104', said('TPL-104.secret', { message }), part.range))
            }
        } else if (typeof namespace !== 'string' || !allows(context, namespace)) {
            const name = String(namespace)
            const message = `\`${name}\` is not available here`

            issues.push(
                issue('TPL-110', said('TPL-110.namespace', { params: { name }, message }), part.range)
            )
        }
    }

    if (target === 'url') {
        const first = ast.parts[0]

        if (first?.kind !== 'text' || !first.value.startsWith('/') || /^\/[/\\]/.test(first.value)) {
            const message = 'A URL path must start with literal `/`; scheme and host come from the connection'

            issues.push(issue('TPL-131', said('TPL-131.start', { message })))
        } else if (ast.parts.some((part) => part.kind === 'text' && part.value.includes('#'))) {
            const message = 'A URL path cannot contain a fragment (`#`)'

            issues.push(issue('TPL-131', said('TPL-131.fragment', { message })))
        } else if (ast.parts.some((part) => part.kind === 'text' && part.value.includes('\\'))) {
            const message = 'A URL path cannot contain `\\`; use `/`'

            issues.push(issue('TPL-131', said('TPL-131.backslash', { message })))
        }
    }

    return issues
}

// ── Values ─────────────────────────────────────────────────────────────────────────────────────────

const MISSING = Symbol('missing')
type Value = unknown

class RenderError extends Error {
    readonly issue: Issue

    constructor(code: string, message: string, range?: Issue['range']) {
        super(message)
        this.issue = issue(code, message, range)
    }
}

/** RFC 3339 UTC, without milliseconds when they are zero. */
const timestamp = (date: Date) => date.toISOString().replace('.000Z', 'Z')

const typeName = (value: Value) =>
    value === null
        ? 'null'
        : Array.isArray(value)
          ? 'list'
          : value instanceof Date
            ? 'timestamp'
            : typeof value === 'object'
              ? 'map'
              : typeof value

/** Compact JSON with sorted keys; timestamps as RFC 3339 (§11.5). */
export function stableJson(value: Value): string {
    if (value instanceof Date) {
        return JSON.stringify(timestamp(value))
    }

    if (isSecret(value)) {
        return JSON.stringify('••••')
    }

    if (typeof value === 'bigint') {
        return value.toString()
    }

    if (Array.isArray(value)) {
        return `[${value.map((item) => (item === undefined ? 'null' : stableJson(item))).join(',')}]`
    }

    if (value !== null && typeof value === 'object') {
        const keys = Object.keys(value)
            .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
            .sort()
        return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(',')}}`
    }

    return JSON.stringify(value) ?? 'null'
}

export function stringify(value: Value): string {
    if (value === null || value === undefined || value === MISSING) {
        return ''
    }

    if (typeof value === 'string') {
        return value
    }

    if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
        return String(value)
    }

    if (value instanceof Date) {
        return timestamp(value)
    }

    return stableJson(value)
}

function resolve(path: Segment[], activation: Record<string, unknown>): Value {
    let current: unknown = activation

    for (const segment of path) {
        if (typeof segment === 'number') {
            if (!Array.isArray(current) || segment >= current.length) {
                return MISSING
            }
            current = current[segment]
        } else if (current instanceof Map) {
            if (!current.has(segment)) {
                return MISSING
            }
            current = current.get(segment)
        } else if (
            current !== null &&
            typeof current === 'object' &&
            !Array.isArray(current) &&
            !(current instanceof Date)
        ) {
            if (!Object.hasOwn(current, segment)) {
                return MISSING
            }
            current = (current as Record<string, unknown>)[segment]
        } else {
            return MISSING
        }
    }

    if (typeof current === 'function' || typeof current === 'symbol' || current === undefined) {
        return MISSING
    }

    return plain(current, 0)
}

/** Maps (as CEL and some callers produce) become plain objects, so every later step sees JSON-like data. */
function plain(value: unknown, depth: number): unknown {
    if (depth > 32) {
        throw new RenderError('TPL-132', 'Value is nested more than 32 levels deep')
    }

    if (value instanceof Map) {
        return Object.fromEntries([...value].map(([key, item]) => [String(key), plain(item, depth + 1)]))
    }

    if (Array.isArray(value)) {
        return value.map((item) => plain(item, depth + 1))
    }

    if (value !== null && typeof value === 'object' && !(value instanceof Date) && !isSecret(value)) {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item, depth + 1)]))
    }

    return value
}

const graphemes = (value: string) => {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    return Array.from(segmenter.segment(value), (part) => part.segment)
}

function asString(value: Value, filter: string, range: Issue['range']): string {
    if (typeof value === 'string') {
        return value
    }

    if (
        typeof value === 'number' ||
        typeof value === 'bigint' ||
        typeof value === 'boolean' ||
        value instanceof Date
    ) {
        return stringify(value)
    }

    throw new RenderError('TPL-133', `\`${typeName(value)}\` cannot be used as input to \`${filter}\``, range)
}

const integer = (value: Literal, filter: string, range: Issue['range']) => {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw new RenderError('TPL-104', `Filter \`${filter}\` expects whole numbers`, range)
    }
    return value
}

const DATE_FORMATS: Record<string, string> = {
    iso: 'iso',
    date: 'YYYY-MM-DD',
    datetime: 'YYYY-MM-DD HH:mm',
    time: 'HH:mm'
}

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:\d{2}))?$/

/**
 * A timestamp from an RFC 3339 string with Z or an offset (or a plain date, which is UTC), else
 * undefined. Strings must carry their offset: `new Date('2026-03-08 06:59')` depends on the host's zone.
 */
export function parseTimestamp(value: string): Date | undefined {
    const [, year, month, day] = RFC3339.exec(value) ?? []
    // `Date` reads a day the calendar does not have as one of the next month.
    const date = year && dayExists(Number(year), Number(month), Number(day)) ? new Date(value) : undefined

    return date && !Number.isNaN(date.getTime()) ? date : undefined
}

function formatDate(value: Value, format: string, timeZone: string, range: Issue['range']): string {
    const date = value instanceof Date ? value : typeof value === 'string' ? parseTimestamp(value) : undefined

    if (!date || Number.isNaN(date.getTime())) {
        throw new RenderError(
            'TPL-133',
            `\`${typeName(value)}\` cannot be used as a date; use a timestamp or an RFC 3339 string with Z or an offset`,
            range
        )
    }

    const alias = Object.hasOwn(DATE_FORMATS, format) ? DATE_FORMATS[format] : undefined
    const pattern = alias ?? format

    let parts: Intl.DateTimeFormatPart[]

    try {
        parts = new Intl.DateTimeFormat('en-US', {
            timeZone,
            calendar: 'gregory',
            numberingSystem: 'latn',
            hourCycle: 'h23',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            timeZoneName: 'longOffset'
        }).formatToParts(date)
    } catch {
        throw new RenderError('TPL-104', `Unknown time zone \`${timeZone}\``, range)
    }

    if (pattern === 'iso') {
        return timestamp(date)
    }

    const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? ''
    const offset = get('timeZoneName').replace('GMT', '') || '+00:00'
    const tokens: Record<string, string> = {
        YYYY: get('year').padStart(4, '0'),
        MM: get('month'),
        DD: get('day'),
        HH: get('hour'),
        mm: get('minute'),
        ss: get('second'),
        Z: offset === '+00:00' ? 'Z' : offset
    }

    return pattern.replace(/YYYY|MM|DD|HH|mm|ss|Z/g, (token) => tokens[token] ?? token)
}

interface FilterOptions {
    timezone: string
    range: Issue['range']
}

function applyFilter(value: Value, { name, args }: Filter, options: FilterOptions): Value {
    const { range } = options

    if (name === 'default') {
        return value === MISSING || value === null || value === '' ? args[0] : value
    }

    if (value === MISSING || value === null) {
        return value
    }

    switch (name) {
        case 'lower':
            return asString(value, name, range).toLowerCase()
        case 'upper':
            return asString(value, name, range).toUpperCase()
        case 'trim':
            return asString(value, name, range).trim()
        case 'truncate': {
            const limit = integer(args[0] ?? 0, name, range)

            if (limit < 0) {
                throw new RenderError('TPL-104', 'Filter `truncate` expects a length of 0 or more', range)
            }
            const suffix = typeof args[1] === 'string' ? args[1] : '…'
            const chars = graphemes(asString(value, name, range))

            if (chars.length <= limit) {
                return chars.join('')
            }

            const suffixLength = graphemes(suffix).length
            return limit > suffixLength
                ? chars.slice(0, limit - suffixLength).join('') + suffix
                : chars.slice(0, limit).join('')
        }
        case 'join': {
            if (!Array.isArray(value)) {
                throw new RenderError(
                    'TPL-133',
                    `\`${typeName(value)}\` cannot be used as input to \`join\``,
                    range
                )
            }

            const separator = typeof args[0] === 'string' ? args[0] : ', '
            return value
                .map((item) =>
                    item !== null &&
                    typeof item === 'object' &&
                    !Array.isArray(item) &&
                    !(item instanceof Date) &&
                    Object.hasOwn(item, 'name')
                        ? stringify((item as { name: unknown }).name)
                        : stringify(item)
                )
                .join(separator)
        }
        case 'slice': {
            const start = integer(args[0] ?? 0, name, range)
            const end = args[1] === undefined ? undefined : integer(args[1], name, range)

            if (Array.isArray(value)) {
                return value.slice(start, end)
            }

            return graphemes(asString(value, name, range))
                .slice(start, end)
                .join('')
        }
        case 'json':
            return stableJson(value)
        case 'date':
            return formatDate(
                value,
                typeof args[0] === 'string' ? args[0] : 'iso',
                typeof args[1] === 'string' ? args[1] : options.timezone,
                range
            )
    }
}

// ── Rendering ──────────────────────────────────────────────────────────────────────────────────────

/** Unicode bidi embedding, override and isolate controls (D-07.12). */
const BIDI = /[\u202A-\u202E\u2066-\u2069]/g
/** Control characters other than tab are not allowed in header values. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const HEADER_FORBIDDEN = /[\u0000-\u0008\u000A-\u001F\u007F]/

export type ConfigNode = string | number | boolean | null | ConfigNode[] | { [key: string]: ConfigNode }
export type Rendered = unknown

export interface RenderOptions {
    context: ContextId
    target: Target
    /** Time zone for the `date` filter when it names none; UTC for executor config and mappings. */
    timezone?: string
    /** Missing values are errors (TPL-111). Defaults to true for executor.config and mapping (D-07.8). */
    strict?: boolean
    field?: FieldPolicy
}

interface State {
    activation: Record<string, unknown>
    options: Required<Omit<RenderOptions, 'field'>> & { field: FieldPolicy }
}

function interpolate(part: Extract<TemplatePart, { kind: 'interpolation' }>, state: State): Value {
    if (part.path[0] === 'secrets') {
        return new SecretRef(part.path[1] as string)
    }

    let value = resolve(part.path, state.activation)

    if (
        value === MISSING &&
        state.options.strict &&
        !part.filters.some((filter) => filter.name === 'default')
    ) {
        throw new RenderError(
            'TPL-111',
            `\`${part.path.join('.')}\` has no value and no \`default\` filter`,
            part.range
        )
    }

    for (const filter of part.filters) {
        value = applyFilter(value, filter, { timezone: state.options.timezone, range: part.range })
    }

    return value === MISSING ? null : value
}

/** A value interpolated into a larger string, escaped for its target (§11.6). */
function piece(value: Value, target: Target): string {
    const text = stringify(value)

    switch (target) {
        case 'url':
            return encodeURIComponent(text)
        case 'text':
            return text.replace(BIDI, '')
        default:
            return text
    }
}

function renderString(source: string, state: State): Rendered {
    const { ast, issues } = parseTemplate(source)
    const problems = ast
        ? checkTemplate(ast, state.options.context, state.options.target, state.options.field)
        : issues

    if (!ast || problems.length > 0) {
        throw new RenderError(
            problems[0]?.code ?? 'TPL-100',
            problems[0]?.message ?? 'Invalid template',
            problems[0]?.range
        )
    }

    const [only] = ast.parts
    const { target } = state.options

    // A value that is exactly one interpolation keeps its type in JSON bodies (D-07.6).
    if (ast.parts.length === 1 && only?.kind === 'interpolation' && target === 'body-json') {
        return interpolate(only, state)
    }

    const pieces = ast.parts.map((part) => {
        if (part.kind === 'text') {
            return part.value
        }

        const value = interpolate(part, state)
        return isSecret(value) ? value : piece(value, target)
    })

    if (pieces.some(isSecret)) {
        const flat = pieces.flatMap((item) => (item instanceof SecretString ? item.parts : [item]))
        return flat.length === 1 && flat[0] instanceof SecretRef ? flat[0] : new SecretString(flat)
    }

    return pieces.join('')
}

function renderNode(node: ConfigNode, state: State, depth: number): Rendered {
    if (depth > 32) {
        throw new RenderError('TPL-132', 'Configuration is nested more than 32 levels deep')
    }

    if (typeof node === 'string') {
        return renderString(node, state)
    }

    if (Array.isArray(node)) {
        return node.map((child) => renderNode(child, state, depth + 1))
    }

    if (node !== null && typeof node === 'object') {
        // Keys are literal; only values are rendered.
        return Object.fromEntries(
            Object.entries(node).map(([key, value]) => [key, renderNode(value, state, depth + 1)])
        )
    }

    return node
}

function checkHeader(value: Rendered): void {
    const texts =
        value instanceof SecretString ? value.parts.filter((part) => typeof part === 'string') : [value]

    for (const text of texts) {
        if (typeof text !== 'string' && !(text instanceof SecretRef)) {
            throw new RenderError('TPL-133', `\`${typeName(text)}\` cannot be used as a header value`)
        }

        if (typeof text === 'string' && HEADER_FORBIDDEN.test(text)) {
            throw new RenderError('TPL-130', 'Header value contains a line break or control character')
        }
    }
}

/**
 * The rendered path must stay a path on the connection's host: one leading `/` (`//host` would switch host)
 * and no `.` or `..` segment, which URL parsers resolve even when written as `%2e` (WHATWG URL §4.4).
 */
function checkUrlPath(value: Rendered): void {
    const path = typeof value === 'string' ? (value.split('?')[0] ?? '') : ''

    if (!path.startsWith('/') || path.startsWith('//')) {
        throw new RenderError(
            'TPL-131',
            'A URL path must start with a single `/`; scheme and host come from the connection'
        )
    }

    if (path.split('/').some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment))) {
        throw new RenderError('TPL-131', 'A URL path cannot contain a `.` or `..` segment')
    }
}

/** Mapping targets (GitHub inputs, GitLab variables) are flat string maps (03 §8.5). */
function toStrings(value: Rendered): Rendered {
    if (Array.isArray(value)) {
        return value.map(toStrings)
    }

    if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, stringify(item)]))
    }

    return stringify(value)
}

/** application/x-www-form-urlencoded, as URLSearchParams writes it (WHATWG URL §5.2). */
const formEncode = (text: string) =>
    encodeURIComponent(text)
        .replace(/[!'()~]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
        .replace(/%20/g, '+')

function toForm(value: Rendered): string {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new RenderError(
            'TPL-133',
            `\`${typeName(value)}\` cannot be used as a form body; use a map of fields`
        )
    }

    const pairs: string[] = []

    for (const [key, item] of Object.entries(value)) {
        for (const entry of Array.isArray(item) ? item : [item]) {
            pairs.push(`${formEncode(key)}=${formEncode(stringify(entry))}`)
        }
    }

    return pairs.join('&')
}

export function render(
    node: ConfigNode,
    activation: Record<string, unknown>,
    options: RenderOptions
): { value?: Rendered; error?: Issue } {
    const state: State = {
        activation,
        options: {
            context: options.context,
            target: options.target,
            timezone: options.timezone ?? 'UTC',
            strict: options.strict ?? STRICT_CONTEXTS.includes(options.context),
            field: options.field ?? {}
        }
    }

    try {
        let value = renderNode(node, state, 0)

        switch (options.target) {
            case 'inputs':
            case 'variables':
                value = toStrings(value)
                break
            case 'header':
                checkHeader(value)
                break
            case 'url':
                checkUrlPath(value)
                break
            case 'body-form':
                value = toForm(value)
                break
        }

        const size = typeof value === 'string' ? value.length : stableJson(value).length
        const limit = TEMPLATE_LIMITS.rendered[options.target]

        if (size > limit) {
            throw new RenderError('TPL-132', `Rendered value is larger than ${limit} characters`)
        }

        return { value }
    } catch (error) {
        if (error instanceof RenderError) {
            return { error: error.issue }
        }
        throw error
    }
}
