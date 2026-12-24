// SPDX-License-Identifier: Apache-2.0
// The `http.request` executor config (.plan/11 §18.2–18.3), read twice: as written, with its templates, when
// the configuration is checked, and as rendered when a run is dispatched.

import { base64Encode, type ExecutorValidationInput, type ValidationIssue } from '@grantgate/connector-sdk'
import { type Asked, HIDDEN } from './answer.ts'
import { joinPath } from './url.ts'

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
const DEFAULT_TIMEOUT_MS = 10_000
const MAX_TIMEOUT_MS = 30_000
const MAX_LINKS = 10

/** A setting as text, with the secrets it refers to still by name: they are read last (07 §12). */
export type Part = string | { secret: string }
export type Read = (value: unknown) => Part[] | undefined

export type Auth =
    | { type: 'none' }
    | { type: 'bearer'; secret: Part[] }
    | { type: 'basic'; username: Part[]; secret: Part[] }
    | { type: 'header'; name: string; secret: Part[] }

export interface HttpConfig extends Asked {
    method: (typeof METHODS)[number]
    /** Undefined: the request goes to the base URL as it is. */
    path: string | undefined
    headers: [name: string, value: Part[]][]
    auth: Auth
    contentType: 'json' | 'form'
    timeoutMs: number
    success: (status: number) => boolean
    includeGrantContext: boolean
    retryOnConnectError: boolean
}

export const isPlain = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' &&
    value !== null &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))

/** Where the `}}` that ends an interpolation is: not one inside a quoted filter argument. -1 if none. */
function closeOf(source: string, from: number): number {
    let quote = ''

    for (let at = from; at < source.length; at++) {
        const char = source[at]

        if (quote) {
            if (char === '\\' && source[at + 1] === quote) at++
            else if (char === quote) quote = ''
        } else if (char === '"' || char === "'") {
            quote = char
        } else if (source.startsWith('}}', at)) {
            return at
        }
    }

    return -1
}

/**
 * A template as written, read in one pass by the rules of the renderer's parser (07; a connector may not
 * import it): `\{{` is text, and any interpolation whose path starts at `secrets` is a reference to one.
 * The name is not needed here; every other interpolation is a placeholder.
 */
const written: Read = (value) => {
    if (typeof value !== 'string') return undefined

    const parts: Part[] = []
    let from = 0
    let text = ''

    for (let open = value.indexOf('{{'); open !== -1; open = value.indexOf('{{', from)) {
        if (open > from && value[open - 1] === '\\') {
            text += `${value.slice(from, open - 1)}{{`
            from = open + 2
            continue
        }

        const close = closeOf(value, open + 2)

        // Unclosed: the parser refuses the template, so the rest is left as text.
        if (close === -1) break

        const secret = /^[ \t]*secrets(?![\w-])/.test(value.slice(open + 2, close))

        parts.push(text + value.slice(from, open), secret ? { secret: '' } : 'x')
        text = ''
        from = close + 2
    }

    parts.push(text + value.slice(from))

    return parts
}

/** The text of a setting outside its references. */
const literal = (parts: Part[]) => parts.filter((part) => typeof part === 'string').join('')

/** Text without a secret in it, or undefined. */
const plainText = (parts: Part[] | undefined) =>
    parts?.every((part) => typeof part === 'string') ? parts.join('') : undefined

/** What a header's value may hold (RFC 9110): no line break or control character, nothing past Latin-1. */
export const headerText = (value: string) => value.length <= 8192 && /^[\t\x20-\x7e\x80-\xff]*$/.test(value)

export const basicHeader = (user: string, secret: string) =>
    `Basic ${base64Encode(new TextEncoder().encode(`${user}:${secret}`))}`

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/

/**
 * Set by Grant, by its transport or by `contentType`; or changing how the request is read or what comes
 * back of the answer (the transport decompresses nothing, and `runRef` and links need all of it).
 */
const RESERVED =
    /^(?:host|content-length|content-type|content-encoding|content-range|transfer-encoding|accept-encoding|range|connection|keep-alive|upgrade|te|trailer|expect|proxy-.*|idempotency-key|user-agent|traceparent|tracestate|x-grant-.*)$/i

/** Which name is wrong, as far as it reads as one: what follows may be a value pasted by mistake. */
function badName(name: string) {
    const allowed = "Use letters, digits and !#$%&'*+.^_`|~- only, as in X-Request-Source."

    if (name.length > 100) return `A header name is longer than 100 characters. ${allowed}`

    const [head] = /^[A-Za-z0-9-]*/.exec(name) ?? []

    return head
        ? `The header name beginning "${head.slice(0, 40)}" holds a character HTTP does not allow. ${allowed}`
        : `A header name starts with a character HTTP does not allow. ${allowed}`
}

/** RFC 6901, naming something inside the answer. */
const POINTER = /^(?:\/(?:[^~/]|~[01])*)+$/

/** A secret is read only for headers and auth (D-18). */
const isPointer = (value: unknown): value is string =>
    typeof value === 'string' && POINTER.test(value) && plainText(written(value)) !== undefined

function successOf(success: unknown): HttpConfig['success'] | undefined {
    if (success !== undefined && !isPlain(success)) return undefined

    const codes = success?.statusCodes ?? '200-299'
    const valid = (code: unknown) => Number.isInteger(code) && Number(code) >= 100 && Number(code) <= 599

    if (Array.isArray(codes)) {
        return codes.length > 0 && codes.every(valid) ? (status) => codes.includes(status) : undefined
    }

    const [, from, to] = /^(\d{3})-(\d{3})$/.exec(typeof codes === 'string' ? codes : '') ?? []
    const min = Number(from)
    const max = Number(to)

    return valid(min) && valid(max) && min <= max ? (status) => status >= min && status <= max : undefined
}

export function readConfig(input: unknown, read: Read): { config: HttpConfig; issues: ValidationIssue[] } {
    const raw = isPlain(input) ? input : {}
    const issues: ValidationIssue[] = []
    const error = (code: string, path: string, message: string) => {
        issues.push({ code: `executor.http.${code}`, severity: 'error', message, path })
    }
    const flag = (key: 'includeGrantContext' | 'retryOnConnectError') => {
        const value = raw[key] ?? true

        if (typeof value !== 'boolean')
            error('invalid_flag', `config.${key}`, `${key} must be true or false.`)

        return value !== false
    }

    const method = METHODS.find((each) => each === (raw.method ?? 'POST'))

    if (!method) error('invalid_method', 'config.method', `method must be one of ${METHODS.join(', ')}.`)

    if (raw.url !== undefined) {
        error(
            'url_unsupported',
            'config.url',
            'An HTTP action takes `path`, added to the connection’s base URL, not a `url`.'
        )
    }

    const path = raw.path === undefined ? undefined : plainText(read(raw.path))

    if (raw.path !== undefined && (!path || !joinPath(new URL('https://base.invalid/base'), path))) {
        error(
            'invalid_path',
            'config.path',
            'path must start with one /, use URL characters only (percent-encode others), and hold no secret, backslash, #, or . and .. segment.'
        )
    }

    const headers: HttpConfig['headers'] = []
    const names = new Set<string>()

    if (raw.headers !== undefined && !isPlain(raw.headers)) {
        error('invalid_header', 'config.headers', 'headers must be a map of names to values.')
    }

    for (const [name, value] of Object.entries(isPlain(raw.headers) ? raw.headers : {})) {
        const parts = read(value)

        if (!HEADER_NAME.test(name)) {
            error('invalid_header', 'config.headers', badName(name))
        } else if (RESERVED.test(name)) {
            error('reserved_header', 'config.headers', `${name} is set by Grant. Remove it from headers.`)
        } else if (names.has(name.toLowerCase())) {
            error('invalid_header', 'config.headers', `The header ${name} is written twice. Keep one.`)
        } else if (!parts || !headerText(literal(parts))) {
            error(
                'invalid_header',
                'config.headers',
                `The header ${name} must be text of at most 8 KB, without line breaks, control characters or characters outside Latin-1.`
            )
        } else {
            headers.push([name, parts])
        }

        names.add(name.toLowerCase())
    }

    let auth: Auth = { type: 'none' }
    const given = raw.auth ?? auth
    const { type, name, username } = isPlain(given) ? given : {}

    if (type === 'standard_webhooks') {
        error(
            'standard_webhooks_unsupported',
            'config.auth',
            'standard_webhooks signing is not available yet: Grant keeps no webhook keys. Use bearer, basic or header auth.'
        )
    } else if (type === 'bearer' || type === 'basic' || type === 'header') {
        const secret = isPlain(given) ? read(given.secret) : undefined
        const user = read(username)

        if (!secret?.some((part) => typeof part !== 'string')) {
            error(
                'invalid_auth',
                'config.auth',
                'auth.secret must refer to a secret, such as {{ secrets.API_TOKEN }}: the configuration holds none.'
            )
        } else if (type === 'basic') {
            if (!user || /[:\p{Cc}]/u.test(literal(user))) {
                error(
                    'invalid_auth',
                    'config.auth',
                    'auth.username is needed, as text without a colon or a line break.'
                )
            } else if (
                /\p{Cc}/u.test(literal(secret)) ||
                !headerText(basicHeader(literal(user), literal(secret)))
            ) {
                error(
                    'invalid_auth',
                    'config.auth',
                    'auth.username and auth.secret must fit 8 KB, without line breaks or control characters.'
                )
            } else {
                auth = { type, username: user, secret }
            }
        } else if (!headerText(`${type === 'bearer' ? 'Bearer ' : ''}${literal(secret)}`)) {
            error(
                'invalid_auth',
                'config.auth',
                'auth.secret must fit 8 KB, without line breaks, control characters or characters outside Latin-1.'
            )
        } else if (type === 'bearer') {
            auth = { type, secret }
        } else if (typeof name !== 'string' || !HEADER_NAME.test(name)) {
            error('invalid_auth', 'config.auth', 'auth.name must name the header that carries the secret.')
        } else if (RESERVED.test(name)) {
            error('reserved_header', 'config.auth', `${name} is set by Grant. Choose another header.`)
        } else {
            auth = { type, name, secret }
        }
    } else if (type !== 'none') {
        error('invalid_auth', 'config.auth', 'auth.type must be none, bearer, basic or header.')
    }

    const authHeader = auth.type === 'header' ? auth.name : auth.type === 'none' ? undefined : 'authorization'

    if (authHeader && names.has(authHeader.toLowerCase())) {
        error(
            'auth_header_conflict',
            'config.auth',
            `Both auth and headers set ${authHeader}. Remove it from one of them.`
        )
    }

    const contentType = raw.contentType ?? 'json'

    if (contentType !== 'json' && contentType !== 'form') {
        error('invalid_content_type', 'config.contentType', 'contentType must be json or form.')
    }

    // Not `Number()`: it throws on an object whose own toString and valueOf are not functions.
    const asked = raw.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const timeoutMs = typeof asked === 'number' && Number.isInteger(asked) ? asked : 0

    if (timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
        error('invalid_timeout', 'config.timeoutMs', `timeoutMs must be from 1 to ${MAX_TIMEOUT_MS}.`)
    }

    const success = successOf(raw.success)

    if (!success) {
        error(
            'invalid_success_codes',
            'config.success',
            'success.statusCodes must be a list of HTTP statuses or a range such as 200-299.'
        )
    }

    let runRef: HttpConfig['runRef']

    if (raw.runRef !== undefined) {
        const { pointer, urlPointer } = isPlain(raw.runRef) ? raw.runRef : {}

        if (isPointer(pointer) && (urlPointer === undefined || isPointer(urlPointer))) {
            runRef = { pointer, ...(urlPointer !== undefined && { urlPointer }) }
        } else {
            error(
                'invalid_run_ref',
                'config.runRef',
                'runRef needs a JSON Pointer such as /id in pointer, and may have one in urlPointer.'
            )
        }
    }

    const listed = Array.isArray(raw.links) ? raw.links : []
    const links = listed.flatMap((link: unknown) => {
        const { label, pointer } = isPlain(link) ? link : {}
        const text = plainText(read(label))

        // Stored with the run, so the same characters are refused as in what is kept of an answer.
        const fits = text && text.length <= 100 && !HIDDEN.test(text)

        return fits && isPointer(pointer) ? [{ label: text, pointer }] : []
    })

    if (
        (raw.links !== undefined && !Array.isArray(raw.links)) ||
        links.length !== listed.length ||
        links.length > MAX_LINKS
    ) {
        error(
            'invalid_links',
            'config.links',
            `links takes at most ${MAX_LINKS} entries of a JSON Pointer such as /url and a label of up to 100 characters, without secrets, control or invisible characters.`
        )
    }

    if (raw.status !== undefined) {
        error(
            'status_unsupported',
            'config.status',
            'Grant does not poll HTTP targets yet. Remove status, and use the callback or manual result mode.'
        )
    }

    const config: HttpConfig = {
        method: method ?? 'POST',
        path,
        headers,
        auth,
        contentType: contentType === 'form' ? 'form' : 'json',
        timeoutMs,
        success: success ?? (() => false),
        ...(runRef && { runRef }),
        links,
        includeGrantContext: flag('includeGrantContext'),
        retryOnConnectError: flag('retryOnConnectError')
    }

    return { config, issues }
}

export function validateHttpRequest(input: ExecutorValidationInput): ValidationIssue[] {
    const { config, issues } = readConfig(input.config, written)
    const error = (code: string, path: string, message: string) => {
        issues.push({ code: `executor.http.${code}`, severity: 'error', message, path })
    }

    if (input.resultMode === 'provider_status') {
        error(
            'provider_status_unsupported',
            'config',
            'Grant cannot read a status from an HTTP target. Use the callback, manual or fire_and_forget result mode.'
        )
    }

    if (input.resultMode === 'callback' && !config.includeGrantContext) {
        error(
            'callback_needs_context',
            'config.includeGrantContext',
            'The callback result mode needs grant_context. Turn includeGrantContext on.'
        )
    }

    if (config.method === 'GET' && input.mappingKeys.length > 0) {
        error(
            'get_has_no_body',
            'mapping',
            'A GET request sends no body. Remove the mapping or change method.'
        )
    }

    return issues
}
