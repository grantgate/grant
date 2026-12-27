// SPDX-License-Identifier: Apache-2.0
// The `http.request` executor config (.plan/11 §18.2–18.3), read twice: as written, with its templates, when
// the configuration is checked, and as rendered when a run is dispatched.

import {
    base64Encode,
    type ExecutorValidationInput,
    templatePieces,
    type ValidationIssue
} from '@grantgate/connector-sdk'
import { type Asked, HIDDEN } from './answer.ts'
import { joinPath } from './url.ts'

export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
export const DEFAULT_TIMEOUT_MS = 10_000
export const MAX_TIMEOUT_MS = 30_000
export const MAX_LINKS = 10
export const DEFAULT_SUCCESS_CODES = '200-299'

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

/**
 * What a template may complete at the end of a text: a `%` or `~` escape, and the bytes before it that begin
 * a UTF-8 character of two, three or four and do not end it. Whole characters are not part of it.
 */
const OPEN_ESCAPE =
    /(?:(?:%(?:c[2-9a-f]|d[0-9a-f])|%e[0-9a-f](?:%[89ab][0-9a-f])?|%f[0-4](?:%[89ab][0-9a-f]){0,2})(?:%[0-9a-f]?)?|%[0-9a-f]?|~)$/i

/**
 * A template as written: every interpolation that reads no secret is a placeholder. An escape that one may
 * complete is left out, for the dispatch to judge.
 */
const written: Read = (value) => {
    if (typeof value !== 'string') return undefined

    const pieces = templatePieces(value)

    // Text stands first and last, so every text but the last has an interpolation after it.
    return pieces.map((piece, at) => {
        if (typeof piece !== 'string') return piece.secret ? { secret: '' } : 'x'

        return at < pieces.length - 1 ? piece.replace(OPEN_ESCAPE, '') : piece
    })
}

const refersToSecret = (parts: Part[] | undefined) => parts?.some((part) => typeof part !== 'string') ?? false

/**
 * What to say of a setting that is written as it is (11 §18.2) and has no usable value: that it takes no
 * template, or no secret (D-18), when it holds one, and `usual` in any case.
 */
function said(value: unknown, setting: string, usual: string) {
    const held = (Array.isArray(value) ? value : [value]).flatMap((each) =>
        typeof each === 'string' ? templatePieces(each).filter((piece) => typeof piece !== 'string') : []
    )

    if (held.some((piece) => piece.secret)) return `A secret cannot be used in ${setting}. ${usual}`

    return held.length > 0 ? `${setting} must be chosen directly, not written as a template. ${usual}` : usual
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

/**
 * A header said without its name, which may be a value pasted where the name belongs. The length helps to tell
 * which one is meant, as a stored document may order its keys anew.
 */
export const headerAt = (name: string, place: number) =>
    `Header ${place} of headers (a name of ${name.length} characters)`

function badName(name: string, place: number) {
    const problem =
        name.length > 100 ? 'is longer than 100 characters' : 'holds a character HTTP does not allow'

    return `${headerAt(name, place)} ${problem}. Use letters, digits and !#$%&'*+.^_\`|~- only, as in X-Request-Source.`
}

/** The header that auth sets, if it sets one. */
const headerOf = (auth: Auth) => {
    if (auth.type === 'none') return undefined

    return auth.type === 'header' ? auth.name : 'authorization'
}

/** Headers whose value is a credential. */
const CREDENTIAL = /^(?:authorization|cookie)$/i
const AUTH_KEYS = ['type', 'secret', 'username', 'name']
const NO_SECRET =
    'auth.secret must refer to a secret, such as {{ secrets.API_TOKEN }}: the configuration holds none.'

/** RFC 6901, naming something inside the answer. */
const POINTER = /^(?:\/(?:[^~/]|~[01])*)+$/

/**
 * Judged as `read` gives it. As written, that leaves out what its templates hold, such as what a filter is
 * given, and what a template gives is for the dispatch to judge. A secret is read only for headers and auth
 * (D-18).
 */
function isPointer(value: unknown, read: Read): value is string {
    const text = plainText(read(value))

    if (text === undefined) return false

    const [first, ...more] = read === written ? templatePieces(value as string) : []

    // A template that begins it may give its `/` and more: what follows is judged as after one.
    return POINTER.test(first === '' && more.length > 0 ? `/${text}` : text)
}

function successOf(success: unknown): HttpConfig['success'] | undefined {
    if (success !== undefined && !isPlain(success)) return undefined

    const codes = success?.statusCodes ?? DEFAULT_SUCCESS_CODES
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

        if (typeof value !== 'boolean') {
            error('invalid_flag', `config.${key}`, said(value, key, `${key} must be true or false.`))
        }

        return value !== false
    }

    const method = METHODS.find((each) => each === (raw.method ?? 'POST'))

    if (!method) {
        const usual = `method must be one of ${METHODS.join(', ')}.`

        error('invalid_method', 'config.method', said(raw.method, 'method', usual))
    }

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
    /** Where each name is first written, without its case. */
    const names = new Map<string, number>()

    if (raw.headers !== undefined && !isPlain(raw.headers)) {
        error('invalid_header', 'config.headers', 'headers must be a map of names to values.')
    }

    for (const [at, [name, value]] of Object.entries(isPlain(raw.headers) ? raw.headers : {}).entries()) {
        const parts = read(value)

        if (!HEADER_NAME.test(name)) {
            error('invalid_header', 'config.headers', badName(name, at + 1))
        } else if (RESERVED.test(name)) {
            const told = headerAt(name, at + 1)

            error('reserved_header', 'config.headers', `${told} is set by Grant. Remove it from headers.`)
        } else if (names.has(name.toLowerCase())) {
            error('invalid_header', 'config.headers', `${headerAt(name, at + 1)} is written twice. Keep one.`)
        } else if (!parts || !headerText(literal(parts))) {
            error(
                'invalid_header',
                'config.headers',
                `${headerAt(name, at + 1)} must be text of at most 8 KB, without line breaks, control characters or characters outside Latin-1.`
            )
        } else {
            headers.push([name, parts])
        }

        if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), at + 1)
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

        if (!secret || !refersToSecret(secret)) {
            error('invalid_auth', 'config.auth', NO_SECRET)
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
            const usual = 'auth.name must name the header that carries the secret.'

            error('invalid_auth', 'config.auth', said(name, 'auth.name', usual))
        } else if (RESERVED.test(name)) {
            const usual = 'auth.name names a header that Grant sets itself. Choose another header.'

            error('reserved_header', 'config.auth', usual)
        } else {
            auth = { type, name, secret }
        }
    } else if (type !== 'none') {
        const usual = 'auth.type must be none, bearer, basic or header.'

        error('invalid_auth', 'config.auth', said(type, 'auth.type', usual))
    }

    const authHeader = headerOf(auth)
    const clash = authHeader === undefined ? undefined : names.get(authHeader.toLowerCase())

    if (clash !== undefined) {
        // `authorization` is Grant's own word for bearer and basic; a name written in auth is not repeated.
        const said =
            auth.type === 'header'
                ? `${headerAt(auth.name, clash)} is set by auth too`
                : 'Both auth and headers set authorization'

        error('auth_header_conflict', 'config.auth', `${said}. Remove it from one of them.`)
    }

    const contentType = raw.contentType ?? 'json'

    if (contentType !== 'json' && contentType !== 'form') {
        const usual = 'contentType must be json or form.'

        error('invalid_content_type', 'config.contentType', said(contentType, 'contentType', usual))
    }

    // Not `Number()`: it throws on an object whose own toString and valueOf are not functions.
    const asked = raw.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const timeoutMs = typeof asked === 'number' && Number.isInteger(asked) ? asked : 0

    if (timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
        const usual = `timeoutMs must be from 1 to ${MAX_TIMEOUT_MS}.`

        error('invalid_timeout', 'config.timeoutMs', said(asked, 'timeoutMs', usual))
    }

    const success = successOf(raw.success)

    if (!success) {
        const codes = isPlain(raw.success) ? raw.success.statusCodes : undefined
        const usual = 'success.statusCodes must be a list of HTTP statuses or a range such as 200-299.'

        error('invalid_success_codes', 'config.success', said(codes, 'success.statusCodes', usual))
    }

    let runRef: HttpConfig['runRef']

    if (raw.runRef !== undefined) {
        const { pointer, urlPointer } = isPlain(raw.runRef) ? raw.runRef : {}

        if (isPointer(pointer, read) && (urlPointer === undefined || isPointer(urlPointer, read))) {
            runRef = { pointer, ...(urlPointer !== undefined && { urlPointer }) }
        } else {
            const secret = [pointer, urlPointer].some((each) => refersToSecret(read(each)))
            const usual =
                'runRef needs a JSON Pointer such as /id in pointer, and may have one in urlPointer.'

            error(
                'invalid_run_ref',
                'config.runRef',
                secret ? `A secret cannot be used in runRef. ${usual}` : usual
            )
        }
    }

    const listed = Array.isArray(raw.links) ? raw.links : []
    const links = listed.flatMap((link: unknown) => {
        const { label, pointer } = isPlain(link) ? link : {}
        const text = plainText(read(label))

        // Stored with the run, so the same characters are refused as in what is kept of an answer.
        const fits = text && text.length <= 100 && !HIDDEN.test(text)

        return fits && isPointer(pointer, read) ? [{ label: text, pointer }] : []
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

    const auth = isPlain(input.config) ? input.config.auth : undefined

    // Asked of what is stored, not of what a run sends: an action published without it still runs.
    if (isPlain(auth)) {
        const { type, secret } = auth

        // Not of standard_webhooks, which is refused as a whole and has keys of its own.
        if (type !== 'standard_webhooks' && Object.keys(auth).some((key) => !AUTH_KEYS.includes(key))) {
            error(
                'invalid_auth',
                'config.auth',
                'auth takes only type, secret, username and name. Remove the others.'
            )
        }

        // `readConfig` has asked this of the types that send one.
        const sends = type === 'bearer' || type === 'basic' || type === 'header'

        if (!sends && secret !== undefined && !refersToSecret(written(secret))) {
            error('invalid_auth', 'config.auth', NO_SECRET)
        }
    }

    // Only headers that were taken: one already refused is not warned of too.
    const taken = headerOf(config.auth)?.toLowerCase()

    for (const [name, parts] of config.headers) {
        if (CREDENTIAL.test(name) && name.toLowerCase() !== taken && !refersToSecret(parts)) {
            issues.push({
                code: 'executor.http.header_without_secret',
                severity: 'warning',
                message: `${name} refers to no secret, so a credential typed there is stored in the configuration. Use a secret, such as {{ secrets.API_TOKEN }}.`,
                path: 'config.headers'
            })
        }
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
