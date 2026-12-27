// SPDX-License-Identifier: Apache-2.0
// The `http.request` executor (.plan/11 §18). Grant cannot tell whether a target takes the same request
// twice, so every error says whether it may have arrived (D-11.13). Nothing sent (secrets, the run token)
// and nothing of the answer's text goes into an error, a log or what is stored.

import {
    base64UrlEncode,
    type ConnectorContext,
    ConnectorError,
    type ConnectorErrorCode,
    classNameOf,
    type DispatchPreview,
    type DispatchRequest,
    type DispatchResult,
    type Executor,
    type Logger,
    MASK
} from '@grantgate/connector-sdk'
import { keptOf } from './answer.ts'
import {
    basicHeader,
    type HttpConfig,
    headerAt,
    headerText,
    isPlain,
    type Part,
    readConfig,
    validateHttpRequest
} from './config.ts'
import { rendered } from './rendered.ts'
import { baseUrlOf, joinPath } from './url.ts'

const MAX_ANSWER_BYTES = 1024 * 1024

const notSent = (message: string, hint: string) =>
    new ConnectorError('invalid_request', message, { retryable: false, sentToProvider: 'no', hint })

/** Plain JSON only: a secret reference, or anything with a class of its own, never goes in a body (D-18). */
const isJson = (value: unknown): boolean =>
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    Number.isFinite(value) ||
    // The renderer keeps a whole number as a bigint and a timestamp as a Date (07 §11.5).
    typeof value === 'bigint' ||
    (value instanceof Date && !Number.isNaN(value.getTime())) ||
    ((Array.isArray(value) || isPlain(value)) && Object.values(value).every(isJson))

/** RFC 3339 as the renderer writes it: without milliseconds when they are zero. */
const timestamp = (date: Date) => date.toISOString().replace('.000Z', 'Z')

/** JSON as the renderer writes it, every digit of a whole number kept. Keys stay in their order. */
function jsonText(value: unknown): string {
    if (typeof value === 'bigint') return value.toString()
    if (value instanceof Date) return JSON.stringify(timestamp(value))
    if (Array.isArray(value)) return `[${value.map(jsonText).join(',')}]`
    if (!isPlain(value)) return JSON.stringify(value)

    const fields = Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}:${jsonText(item)}`)

    return `{${fields.join(',')}}`
}

function bodyOf(
    mapping: DispatchRequest['mapping'],
    { method, contentType }: HttpConfig
): string | undefined {
    if (mapping.kind === 'inputs') {
        throw notSent(
            'An HTTP request takes a JSON body, not string inputs.',
            'Change the action’s mapping to a JSON body.'
        )
    }

    if (mapping.kind === 'none') return undefined

    const value: unknown = mapping.value

    if (!isJson(value)) {
        throw notSent(
            'The body holds a value that is not plain JSON. Secrets go only in headers and auth.',
            'Map only text, numbers, booleans, timestamps, lists and maps in the action’s mapping.'
        )
    }

    if (method === 'GET') {
        if (isPlain(value) && Object.keys(value).length === 0) return undefined

        throw notSent('A GET request sends no body.', 'Remove the action’s mapping, or change the method.')
    }

    if (contentType === 'json') return jsonText(value)
    if (!isPlain(value))
        throw notSent('A form body is a map of fields.', 'Map fields, or use contentType json.')

    const form = new URLSearchParams()

    for (const [key, item] of Object.entries(value)) {
        for (const each of Array.isArray(item) ? item : [item]) {
            if (Array.isArray(each) || isPlain(each)) {
                throw notSent(
                    `A form body takes single values or lists of them, and ${key} is nested.`,
                    'Flatten the mapping, or use contentType json.'
                )
            }

            form.append(key, each instanceof Date ? timestamp(each) : String(each ?? ''))
        }
    }

    return form.toString()
}

/** Where a secret goes in a request that is only shown: its place is kept, and it is never read. */
const UNREAD = 'unread'

/** Text as it is sent, and as it may be shown: the same but for what came from a secret. */
interface Sent {
    wire: string
    shown: string
}

/**
 * The request as it will leave, its secrets read last (07 §12). With `preview` none is read: `headers` then
 * holds stand-ins and is never sent, and `shown` is what may be said of the request.
 */
async function prepare(ctx: ConnectorContext, request: DispatchRequest, preview = false) {
    const base = baseUrlOf(ctx.connection.config)

    if (!base) {
        throw notSent(
            'The HTTP connection has no usable base URL.',
            'Set an https:// base URL without a user, query, #fragment, spaces, backslashes or . and .. segments on the connection’s page.'
        )
    }

    const { config, issues } = readConfig(request.config, rendered)

    if (issues[0]) {
        throw notSent(
            `The action’s HTTP settings are wrong: ${issues[0].message}`,
            'Correct the action’s settings, then run it again.'
        )
    }

    const url = config.path === undefined ? base : joinPath(base, config.path)

    if (!url) {
        throw notSent(
            'The action’s path cannot be added to the connection’s base URL.',
            'Use a path such as /deploys, without . or .. segments, and check what its template takes in.'
        )
    }

    /** Everything that must never be kept or said, however the target echoes it. */
    const sensitive: string[] = []
    /** The secrets the request refers to, by name. */
    const secrets = new Set<string>()
    const text = async (parts: Part[]): Promise<Sent> => {
        let wire = ''
        let shown = ''

        for (const part of parts) {
            if (typeof part === 'string') {
                wire += part
                shown += part
                continue
            }

            secrets.add(part.secret)
            shown += MASK

            if (preview) {
                wire += UNREAD
                continue
            }

            const value = await ctx.secrets.get(part.secret)

            if (value.trim() === '' || /\p{Cc}/u.test(value)) {
                throw notSent(
                    `The secret ${part.secret} is empty or holds a line break or control character.`,
                    `Set ${part.secret} again on the connection’s page.`
                )
            }

            // Without surrounding spaces, which a header's value loses on the way: an echo has none.
            sensitive.push(value.trim())
            wire += value
        }

        return { wire, shown }
    }
    const headers = new Headers()
    /** The same headers as they may be shown: a `Headers` cannot hold the mask. */
    const shown: Record<string, string> = {}
    const put = (name: string, value: string, asShown = value) => {
        headers.set(name, value)
        // Without the surrounding spaces a header's value loses on the way.
        shown[name.toLowerCase()] = asShown.replace(/^[\t ]+|[\t ]+$/g, '')
    }
    /** `told` says which header it is: a written name may be a value pasted where the name belongs. */
    const set = (name: string, { wire, shown: asShown }: Sent, told = `The header ${name}`) => {
        if (!headerText(wire)) {
            throw notSent(
                `${told} cannot be sent: it is over 8 KB, or holds a line break, a control character or one outside Latin-1.`,
                'Check the settings and secrets it is made of.'
            )
        }

        put(name, wire, asShown)
    }

    for (const [at, [name, parts]] of config.headers.entries()) {
        set(name, await text(parts), headerAt(name, at + 1))
    }

    const { auth } = config

    // A credential is shown as the mask alone, whatever the settings write around the secret.
    if (auth.type === 'bearer') {
        const { wire } = await text(auth.secret)

        set('authorization', { wire: `Bearer ${wire}`, shown: `Bearer ${MASK}` })
    } else if (auth.type === 'header') {
        const { wire } = await text(auth.secret)

        set(auth.name, { wire, shown: MASK }, 'The header auth.name names')
    } else if (auth.type === 'basic') {
        const { wire: user } = await text(auth.username)

        if (/[:\p{Cc}]/u.test(user)) {
            throw notSent(
                'The basic auth user name holds a colon or a line break, which HTTP forbids.',
                'Use a user name without them, in the action’s settings or in the secret it comes from.'
            )
        }

        const header = basicHeader(user, (await text(auth.secret)).wire)

        // The pair as it travels, less the padding an echo may drop.
        sensitive.push(header.slice('Basic '.length).replace(/=+$/, ''))
        set('authorization', { wire: header, shown: `Basic ${MASK}` })
    }

    // The transport decompresses nothing, and `runRef` and links are read from the answer.
    put('accept-encoding', 'identity')
    put('idempotency-key', request.idempotencyKey)
    put('x-grant-run-id', request.run.id)

    if (config.includeGrantContext) {
        if (!request.grantContext) {
            throw notSent(
                'This action sends grant_context, but the run has none.',
                'Run it again. If this repeats, turn includeGrantContext off and do not use the callback result mode.'
            )
        }

        const context = base64UrlEncode(JSON.stringify(request.grantContext))

        sensitive.push(context, request.grantContext.token)
        put('x-grant-context', context)
    }

    const body = bodyOf(request.mapping, config)

    if (body !== undefined) {
        put(
            'content-type',
            config.contentType === 'form'
                ? 'application/x-www-form-urlencoded;charset=UTF-8'
                : 'application/json'
        )
    }

    return { base, url, config, headers, body, sensitive, shown, secrets: [...secrets] }
}

/** Whatever goes wrong before the request is handed over, the target never saw it. */
async function beforeSending<T>(log: Logger, step: () => Promise<T>): Promise<T> {
    try {
        return await step()
    } catch (error) {
        if (error instanceof ConnectorError) {
            throw error.options.sentToProvider === 'no' ? error : error.amended({ sentToProvider: 'no' })
        }

        log.warn('Preparing an HTTP request failed unexpectedly', { errorName: classNameOf(error) })
        throw new ConnectorError(
            'unknown',
            'Preparing the HTTP request failed.',
            {
                retryable: true,
                sentToProvider: 'no',
                hint: 'Check Grant’s server log, and that its database is up.'
            },
            error
        )
    }
}

const checkFirst = (host: string) =>
    `Check at ${host} whether anything started before you run the action again.`

/** What `ctx.http` threw: only what certainly never left may be sent again. */
function sendFailure(log: Logger, error: unknown, host: string, retry: boolean): ConnectorError {
    const unsure = {
        retryable: false,
        sentToProvider: 'unknown',
        hint: checkFirst(host),
        hintLooksFirst: true
    } as const

    if (!(error instanceof ConnectorError)) {
        log.warn('An HTTP request failed unexpectedly', { errorName: classNameOf(error) })
        return new ConnectorError('unknown', `The request to ${host} failed unexpectedly.`, unsure)
    }

    const { retryable, sentToProvider, providerStatus } = error.options

    if (sentToProvider === 'no') return error.amended({ retryable: retryable && retry })

    return new ConnectorError(
        error.code,
        error.code === 'response_too_large'
            ? `${host} answered with more than 1 MB, so Grant cannot tell whether it took the request.`
            : error.message,
        { ...unsure, ...(providerStatus !== undefined && { providerStatus }) }
    )
}

const HINTS: Partial<Record<ConnectorErrorCode, string>> = {
    auth_failed: 'Check the action’s auth settings, and set the secret it uses again.',
    permission_denied: 'Check what these credentials may do at the target.',
    not_found: 'Check the connection’s base URL and the action’s path.',
    // Only 429 is `unavailable` among the 4xx.
    unavailable: 'The target limits how often it is asked: wait, then run the action again.',
    invalid_request: 'Check the method, headers and body against what the target accepts.'
}

const STATUS_CODES: Partial<Record<number, ConnectorErrorCode>> = {
    401: 'auth_failed',
    403: 'permission_denied',
    404: 'not_found',
    409: 'conflict',
    410: 'not_found',
    // Not `rate_limited`: core sends that again by itself, and the request did arrive.
    429: 'unavailable'
}

/** An answer that does not count as success. Which 4xx say the target took nothing on is core's to judge. */
function refusal(status: number, host: string): ConnectorError {
    const answered = `${host} answered HTTP ${status}`
    /** `after` is what to do once the target was looked at; `instead`, a hint that says nothing of looking. */
    const failed = (
        code: ConnectorErrorCode,
        sentToProvider: 'yes' | 'unknown',
        message: string,
        { after, instead }: { after?: string; instead?: string | undefined } = {}
    ) =>
        new ConnectorError(code, message, {
            retryable: false,
            sentToProvider,
            providerStatus: status,
            hint: instead ?? [checkFirst(host), after].filter(Boolean).join(' '),
            ...(instead === undefined && { hintLooksFirst: true })
        })

    if (status >= 500) return failed('unavailable', 'unknown', `${answered}.`)

    if (status >= 400) {
        const code = STATUS_CODES[status] ?? 'invalid_request'

        return failed(code, 'yes', `${answered}.`, { instead: HINTS[code] })
    }

    if (status >= 300) {
        return failed('unknown', 'unknown', `${answered}, a redirect, which Grant does not follow.`, {
            after: 'Use the address that answers in the base URL and path.'
        })
    }

    return failed('unknown', 'unknown', `${answered}, which this action does not count as success.`, {
        after: 'If it means accepted, add it to success.statusCodes.'
    })
}

async function accepted(
    runId: string,
    { base, url, config, sensitive }: Awaited<ReturnType<typeof prepare>>,
    response: Response
): Promise<DispatchResult> {
    // The body is already read; if it cannot be, the request was still accepted.
    const answer = config.runRef || config.links.length > 0 ? await response.text().catch(() => '') : ''
    const { id, url: ran, links, missing } = keptOf(answer, config, base, sensitive)

    return {
        // Core takes a dispatch without an externalRef for one it must look for, and there is no way to
        // look here. Grant's run id is what the target was given, so it stands in.
        externalRef: { id: id ?? runId, ...(ran && { url: ran }) },
        state: {
            httpStatus: response.status,
            ...(links.length > 0 && { links }),
            ...(missing.length > 0 && { missing })
        },
        ...(missing.length > 0 && {
            note: `${url.host} accepted the request, but Grant kept no ${missing.join(', ')}: missing or unusable in the answer, or withheld because it matched something Grant sent.`
        })
    }
}

export function httpExecutor(ctx: ConnectorContext): Executor {
    return {
        async dispatch(request: DispatchRequest): Promise<DispatchResult> {
            const prepared = await beforeSending(ctx.log, () => prepare(ctx, request))
            const { url, config, headers, body } = prepared
            let response: Response

            try {
                response = await ctx.http(url, {
                    method: config.method,
                    headers,
                    ...(body !== undefined && { body }),
                    // Never followed: a redirect could take the credentials, and the run, somewhere else.
                    redirect: 'manual',
                    timeoutMs: config.timeoutMs,
                    maxResponseBytes: MAX_ANSWER_BYTES,
                    operation: 'dispatch',
                    signal: ctx.signal
                })
            } catch (error) {
                throw sendFailure(ctx.log, error, url.host, config.retryOnConnectError)
            }

            if (!config.success(response.status)) throw refusal(response.status, url.host)

            return accepted(request.run.id, prepared, response)
        },

        async preview(request: DispatchRequest): Promise<DispatchPreview> {
            // Whatever token the context came with, what is shown carries the mask.
            const grantContext = request.grantContext && { ...request.grantContext, token: MASK }
            const masked = { ...request, ...(grantContext && { grantContext }) }
            const { url, config, body, shown, secrets } = await beforeSending(ctx.log, () =>
                prepare(ctx, masked, true)
            )

            return {
                request: {
                    method: config.method,
                    url: url.href,
                    headers: shown,
                    ...(body !== undefined && { body })
                },
                secrets,
                notes: []
            }
        },

        validate: validateHttpRequest
    }
}
