// SPDX-License-Identifier: Apache-2.0
// In-memory Google Chat for connector tests (.plan/11 §15.2, §20): the OAuth token endpoint with the
// JWT bearer grant, Google's and the Chat system account's signing keys, spaces, messages, direct
// messages and incoming webhooks, plus builders for the requests Chat sends to an app. It checks what
// the real service checks, so a connector that passes here sends requests Google accepts.

import { base64UrlEncode, decodeJwt, toPem } from '../crypto.ts'
import type { InboundRequest } from '../types.ts'
import { FakeNetworkFailure, type FakeServer } from './context.ts'

export const GOOGLE_OIDC_CERTS = 'https://www.googleapis.com/oauth2/v3/certs'
export const CHAT_SYSTEM_SIGNER = 'chat@system.gserviceaccount.com'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const CHAT_API = 'https://chat.googleapis.com/v1'
const SCOPE = 'https://www.googleapis.com/auth/chat.bot'

export interface FakeGoogleChatOptions {
    /** The app's endpoint: the audience Chat puts in its tokens. */
    hookUrl: string
    projectNumber?: string
    /** Spaces the app is a member of. */
    spaces?: readonly string[]
    /** `spaces/AAAA` → the name people gave it. */
    displayNames?: Record<string, string>
    /** `users/123` → the direct-message space the app shares with that user. */
    directMessages?: Record<string, string>
    /** The test's clock (`createTestClock`), shared with the context, so tokens and checks agree. */
    now: () => Date
}

export interface FakeChatMessage {
    name: string
    space: string
    threadKey?: string
    body: Record<string, unknown>
    viaWebhook: boolean
    updates: number
}

export type FakeChatRoute = 'token' | 'create' | 'patch' | 'space' | 'spaces' | 'dm' | 'jwks'

export type FakeChatFailure =
    | { status: number; body?: unknown; headers?: Record<string, string> }
    | { network: 'connect' | 'timeout' }

export interface TokenOptions {
    /** `google` (the default), `chat` (the Chat system account) or `rogue`, a key Google never published. */
    key?: 'google' | 'chat' | 'rogue'
    kid?: string
    alg?: string
}

export interface FakeChatUser {
    name: string
    displayName?: string
    email?: string
}

export interface FakeGoogleChat {
    servers: FakeServer[]
    projectNumber: string
    /** The add-on's token signer, `service-{project}@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`. */
    addonSigner: string
    /** The posting service account: its JSON key goes in SERVICE_ACCOUNT_KEY. */
    serviceAccount: { clientEmail: string; privateKeyPem: string; json: string }
    messages: FakeChatMessage[]
    counts: { token: number; jwks: number; create: number; patch: number }
    /** The next request to `route` fails this way; each call queues one more failure. */
    failNext(route: FakeChatRoute, failure: FakeChatFailure): void
    /** An incoming webhook URL for `space`, as the space's "Apps & integrations" page gives it. */
    webhookUrl(space: string): string
    /** A Google-signed OIDC ID token, as Chat sends to an add-on or an app with an endpoint-URL audience. */
    idToken(claims: Record<string, unknown>, options?: TokenOptions): Promise<string>
    /** A JWT self-signed by the Chat system account, for an app with a project-number audience. */
    systemToken(claims?: Record<string, unknown>, options?: TokenOptions): Promise<string>
    /** The request Chat sends to the endpoint, with `token` in the Authorization header. */
    request(body: unknown, token?: string): InboundRequest
    /** A Workspace add-on event (11 §20.4). */
    addonEvent(
        kind: 'button' | 'message' | 'added' | 'command',
        options?: {
            user?: FakeChatUser
            space?: string
            message?: string
            parameters?: Record<string, string>
            text?: string
            userIdToken?: string
            /** Of `added`: by a mention or a command, whose own event follows. */
            interactionAdd?: boolean
        }
    ): Record<string, unknown>
    /** A plain Chat app event. */
    chatAppEvent(
        type: 'CARD_CLICKED' | 'MESSAGE' | 'ADDED_TO_SPACE' | 'REMOVED_FROM_SPACE',
        options?: {
            user?: FakeChatUser
            space?: string
            message?: string
            parameters?: Record<string, string>
            text?: string
        }
    ): Record<string, unknown>
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json; charset=utf-8', ...headers }
    })

const STATUS_NAMES: Record<number, string> = {
    400: 'INVALID_ARGUMENT',
    401: 'UNAUTHENTICATED',
    403: 'PERMISSION_DENIED',
    404: 'NOT_FOUND',
    429: 'RESOURCE_EXHAUSTED',
    500: 'INTERNAL',
    503: 'UNAVAILABLE'
}

/** Google's error envelope. */
const googleError = (status: number, message: string) =>
    json({ error: { code: status, message, status: STATUS_NAMES[status] ?? 'UNKNOWN' } }, status)

type KeyPair = { pair: CryptoKeyPair; kid: string }

async function rsaKey(kid: string): Promise<KeyPair> {
    const pair = (await crypto.subtle.generateKey(
        {
            name: 'RSASSA-PKCS1-v1_5',
            modulusLength: 2048,
            publicExponent: new Uint8Array([1, 0, 1]),
            hash: 'SHA-256'
        },
        true,
        ['sign', 'verify']
    )) as CryptoKeyPair

    return { pair, kid }
}

async function publicJwk({ pair, kid }: KeyPair): Promise<JsonWebKey & { kid: string }> {
    const { n, e } = await crypto.subtle.exportKey('jwk', pair.publicKey)

    return { kty: 'RSA', alg: 'RS256', use: 'sig', n, e, kid }
}

async function sign(
    key: KeyPair,
    claims: Record<string, unknown>,
    options: TokenOptions = {}
): Promise<string> {
    const header = { alg: options.alg ?? 'RS256', typ: 'JWT', kid: options.kid ?? key.kid }
    const input = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(claims))}`
    const signature = await crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        key.pair.privateKey,
        new TextEncoder().encode(input)
    )

    return `${input}.${base64UrlEncode(new Uint8Array(signature))}`
}

/** What `spaces.list` takes as its filter: space types, joined by OR. */
const SPACE_FILTER =
    /^spaceType = "(SPACE|GROUP_CHAT|DIRECT_MESSAGE)"( OR spaceType = "(SPACE|GROUP_CHAT|DIRECT_MESSAGE)")*$/

/** Widgets in a cardsV2 card, as Chat counts them against its limit of 100. */
const widgetCount = (card: { sections?: Array<{ widgets?: unknown[] }> }) =>
    (card.sections ?? []).reduce((sum, section) => sum + (section.widgets?.length ?? 0), 0)

/** Chat refuses a whole message for one bad widget: an empty link or an empty button row (BH-01, PV-06). */
function invalidCard(body: Record<string, unknown>): string | undefined {
    const cards = body.cardsV2 as
        | Array<{ cardId?: string; card?: { sections?: Array<{ widgets?: unknown[] }> } }>
        | undefined

    for (const entry of cards ?? []) {
        if (!entry.card) {
            return 'cardsV2[0].card is required.'
        }

        if (widgetCount(entry.card) > 100) {
            return 'A card can have at most 100 widgets.'
        }

        const text = JSON.stringify(entry.card)

        if (/"openLink":\{"url":""\}/.test(text) || /"url":""/.test(text)) {
            return 'Invalid link: the URL is empty.'
        }

        if (/"buttons":\[\]/.test(text)) {
            return 'A buttonList needs at least one button.'
        }
    }

    return undefined
}

/**
 * The link of an answer to a hook: the button of its card that opens a page, if it has one. Throws for a card
 * Chat would refuse.
 */
export function linkIn(message: unknown): { label: string; url: string } | undefined {
    const problem = invalidCard(message as Record<string, unknown>)

    if (problem) {
        throw new Error(`Chat would refuse this answer: ${problem}`)
    }

    const { cardsV2 = [] } = message as {
        cardsV2?: Array<{ card: { sections: Array<{ widgets: Array<{ buttonList?: ButtonList }> }> } }>
    }
    const button = cardsV2
        .flatMap(({ card }) => card.sections)
        .flatMap(({ widgets }) => widgets)
        .flatMap(({ buttonList }) => buttonList?.buttons ?? [])
        .find(({ onClick }) => onClick.openLink)

    return button && { label: button.text, url: button.onClick.openLink?.url as string }
}

interface ButtonList {
    buttons: Array<{ text: string; onClick: { openLink?: { url: string } } }>
}

/**
 * RSA keys are slow to make, so every fake in a test process shares one set: Google's, the Chat system
 * account's, a rogue key under Google's kid, and the posting service account's.
 */
let sharedKeys:
    | Promise<{ google: KeyPair; chatSystem: KeyPair; rogue: KeyPair; account: KeyPair }>
    | undefined

const keysOnce = () => {
    sharedKeys ??= Promise.all([rsaKey('g1'), rsaKey('c1'), rsaKey('g1'), rsaKey('sa1')]).then(
        ([google, chatSystem, rogue, account]) => ({ google, chatSystem, rogue, account })
    )
    return sharedKeys
}

export async function fakeGoogleChat(options: FakeGoogleChatOptions): Promise<FakeGoogleChat> {
    const { google, chatSystem, rogue, account } = await keysOnce()
    const { now } = options
    const projectNumber = options.projectNumber ?? '123456789012'
    const spaces = new Set(options.spaces ?? ['spaces/AAAA'])
    const directMessages = options.directMessages ?? {}
    const clientEmail = `grant-poster@acme-${projectNumber}.iam.gserviceaccount.com`
    const privateKeyPem = toPem(
        'PRIVATE KEY',
        new Uint8Array(await crypto.subtle.exportKey('pkcs8', account.pair.privateKey))
    )
    const failures = new Map<FakeChatRoute, FakeChatFailure[]>()
    const accessTokens = new Map<string, number>()
    const webhooks = new Map<string, { key: string; token: string }>()
    const messages: FakeChatMessage[] = []
    const counts = { token: 0, jwks: 0, create: 0, patch: 0 }
    let nextToken = 1

    const failure = (route: FakeChatRoute): Response | undefined => {
        const next = failures.get(route)?.shift()

        if (!next) {
            return undefined
        }

        if ('network' in next) {
            throw new FakeNetworkFailure(next.network)
        }

        return json(
            next.body ?? { error: { code: next.status, message: 'Simulated failure' } },
            next.status,
            next.headers
        )
    }

    const seconds = () => Math.floor(now().getTime() / 1000)

    const authorized = (request: Request) => {
        const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
        const expiresAt = accessTokens.get(token)

        return expiresAt !== undefined && expiresAt > now().getTime()
    }

    async function exchange(request: Request): Promise<Response> {
        counts.token++
        const failed = failure('token')

        if (failed) {
            return failed
        }

        const form = new URLSearchParams(await request.text())
        const assertion = decodeJwt(form.get('assertion') ?? '')
        const deny = (description: string) =>
            json({ error: 'invalid_grant', error_description: description }, 400)

        if (form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer' || !assertion) {
            return json({ error: 'unsupported_grant_type', error_description: 'Invalid grant_type.' }, 400)
        }

        const valid = await crypto.subtle.verify(
            'RSASSA-PKCS1-v1_5',
            account.pair.publicKey,
            assertion.signature as Uint8Array<ArrayBuffer>,
            new TextEncoder().encode(assertion.signingInput)
        )
        const { iss, scope, aud, iat, exp } = assertion.claims as Record<string, unknown>

        if (!valid || assertion.header.alg !== 'RS256') {
            return deny('Invalid JWT Signature.')
        }

        if (iss !== clientEmail) {
            return deny('Invalid JWT: iss is not a known service account.')
        }

        if (aud !== TOKEN_URL) {
            return deny('Invalid JWT: aud must be the token endpoint.')
        }

        if (
            typeof iat !== 'number' ||
            typeof exp !== 'number' ||
            exp <= seconds() ||
            exp - iat > 3600 ||
            iat > seconds() + 60
        ) {
            return deny(
                'Invalid JWT: Token must be a short-lived token (60 minutes) and in a reasonable timeframe.'
            )
        }

        if (typeof scope !== 'string' || !scope.split(' ').includes(SCOPE)) {
            return json({ error: 'invalid_scope', error_description: 'Invalid OAuth scope.' }, 400)
        }

        const token = `ya29.fake-${nextToken++}`

        accessTokens.set(token, now().getTime() + 3599_000)
        return json({ access_token: token, expires_in: 3599, token_type: 'Bearer' })
    }

    async function createMessage(request: Request, url: URL, space: string): Promise<Response> {
        counts.create++
        const webhook = webhooks.get(space)
        const viaWebhook =
            webhook !== undefined &&
            url.searchParams.get('key') === webhook.key &&
            url.searchParams.get('token') === webhook.token

        if (!viaWebhook && !authorized(request)) {
            return googleError(401, 'Request had invalid authentication credentials.')
        }

        const failed = failure('create')

        if (failed) {
            return failed
        }

        if (!viaWebhook && !spaces.has(space) && !Object.values(directMessages).includes(space)) {
            return googleError(403, 'This Chat app is not a member of this space.')
        }

        const body = (await request.json()) as Record<string, unknown>
        const problem = invalidCard(body)

        if (problem) {
            return googleError(400, `Invalid JSON payload received. ${problem}`)
        }

        if (url.searchParams.has('threadKey')) {
            return googleError(
                400,
                'threadKey in the query is deprecated here: use thread.threadKey in the body.'
            )
        }

        const threadKey = (body.thread as { threadKey?: string } | undefined)?.threadKey
        const message: FakeChatMessage = {
            name: `${space}/messages/m${messages.length + 1}`,
            space,
            ...(threadKey && { threadKey }),
            body,
            viaWebhook,
            updates: 0
        }

        messages.push(message)
        return json({
            name: message.name,
            space: { name: space },
            thread: {
                name: `${space}/threads/${threadKey ?? message.name.split('/').at(-1)}`,
                ...(threadKey && { threadKey })
            },
            createTime: now().toISOString(),
            ...body
        })
    }

    async function patchMessage(request: Request, url: URL, name: string): Promise<Response> {
        counts.patch++

        if (!authorized(request)) {
            return googleError(401, 'Request had invalid authentication credentials.')
        }

        const failed = failure('patch')

        if (failed) {
            return failed
        }

        const message = messages.find((candidate) => candidate.name === name)
        const mask = (url.searchParams.get('updateMask') ?? '').split(',').filter(Boolean)
        // Not `markupSyntax`: it goes in the body with `text`, and Chat refuses it in the mask.
        const allowed = ['text', 'attachment', 'cards', 'cardsV2', 'accessoryWidgets']

        if (!message) {
            return googleError(404, 'Message not found.')
        }

        if (message.viaWebhook) {
            return googleError(403, 'The app cannot update a message it did not create.')
        }

        if (mask.length === 0 || mask.some((field) => !allowed.includes(field))) {
            return googleError(400, `Invalid update mask: ${mask.join(',')}`)
        }

        const body = (await request.json()) as Record<string, unknown>
        const problem = invalidCard(body)

        if (problem) {
            return googleError(400, `Invalid JSON payload received. ${problem}`)
        }

        for (const field of mask) {
            message.body[field] = body[field]
        }

        message.updates++
        return json({ name, ...message.body })
    }

    const googleApis: FakeServer = {
        url: 'https://www.googleapis.com/',
        async fetch(request) {
            counts.jwks++
            const failed = failure('jwks')

            if (failed) {
                return failed
            }

            const url = new URL(request.url)

            if (url.href === GOOGLE_OIDC_CERTS) {
                return json({ keys: [await publicJwk(google)] })
            }

            if (url.href === `https://www.googleapis.com/service_accounts/v1/jwk/${CHAT_SYSTEM_SIGNER}`) {
                return json({ keys: [await publicJwk(chatSystem)] })
            }

            return googleError(404, 'Not found.')
        }
    }

    const oauth: FakeServer = {
        url: 'https://oauth2.googleapis.com/',
        async fetch(request) {
            return request.method === 'POST' && request.url === TOKEN_URL
                ? exchange(request)
                : googleError(404, 'Not found.')
        }
    }

    /** `spaces.list`: the spaces the app is in, a page at a time; direct messages only where asked for. */
    function listSpaces(request: Request, url: URL): Response {
        if (!authorized(request)) {
            return googleError(401, 'Request had invalid authentication credentials.')
        }

        const failed = failure('spaces')

        if (failed) {
            return failed
        }

        const filter = url.searchParams.get('filter')

        if (filter !== null && !SPACE_FILTER.test(filter)) {
            return googleError(400, `Invalid filter: ${filter}`)
        }

        const direct = filter === null || filter.includes('"DIRECT_MESSAGE"')
        const all = [
            ...[...spaces].map((name) => ({
                name,
                spaceType: 'SPACE',
                ...(options.displayNames?.[name] !== undefined && { displayName: options.displayNames[name] })
            })),
            ...(direct
                ? Object.values(directMessages).map((name) => ({ name, spaceType: 'DIRECT_MESSAGE' }))
                : [])
        ]
        const size = Math.min(Number(url.searchParams.get('pageSize') ?? 100), 1000)
        const from = Number(url.searchParams.get('pageToken') ?? 0)
        const page = all.slice(from, from + size)

        // Google leaves an empty list out altogether.
        return json({
            ...(page.length > 0 && { spaces: page }),
            ...(from + size < all.length && { nextPageToken: String(from + size) })
        })
    }

    const chat: FakeServer = {
        url: `${CHAT_API}/`,
        async fetch(request) {
            const url = new URL(request.url)
            const path = url.pathname.replace(/^\/v1\//, '')
            const create = /^(spaces\/[^/]+)\/messages$/.exec(path)
            const patch = /^(spaces\/[^/]+\/messages\/[^/]+)$/.exec(path)
            const space = /^(spaces\/[^/:]+)$/.exec(path)

            if (request.method === 'POST' && create) {
                return createMessage(request, url, create[1] as string)
            }

            if (request.method === 'PATCH' && patch) {
                return patchMessage(request, url, patch[1] as string)
            }

            if (request.method === 'GET' && path === 'spaces:findDirectMessage') {
                if (!authorized(request)) {
                    return googleError(401, 'Request had invalid authentication credentials.')
                }

                const failed = failure('dm')
                const user = url.searchParams.get('name') ?? ''

                if (failed) {
                    return failed
                }

                // With app authentication only the user's id works; the email alias is for user auth.
                if (!/^users\/\d+$/.test(user)) {
                    return googleError(400, 'Invalid user name: use users/{id}.')
                }

                const dm = directMessages[user]

                return dm
                    ? json({ name: dm, spaceType: 'DIRECT_MESSAGE' })
                    : googleError(404, 'Direct message not found.')
            }

            if (request.method === 'GET' && path === 'spaces') {
                return listSpaces(request, url)
            }

            if (request.method === 'GET' && space) {
                if (!authorized(request)) {
                    return googleError(401, 'Request had invalid authentication credentials.')
                }

                const failed = failure('space')

                if (failed) {
                    return failed
                }

                return spaces.has(space[1] as string)
                    ? json({ name: space[1], spaceType: 'SPACE' })
                    : googleError(403, 'This Chat app is not a member of this space.')
            }

            return googleError(404, 'Not found.')
        }
    }

    const user: FakeChatUser = { name: 'users/1001', displayName: 'Alice', email: 'alice@example.com' }
    const defaultSpace = options.spaces?.[0] ?? 'spaces/AAAA'

    return {
        servers: [googleApis, oauth, chat],
        projectNumber,
        addonSigner: `service-${projectNumber}@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`,
        serviceAccount: {
            clientEmail,
            privateKeyPem,
            json: JSON.stringify({
                type: 'service_account',
                client_email: clientEmail,
                private_key: privateKeyPem
            })
        },
        messages,
        counts,
        failNext: (route, next) => {
            failures.set(route, [...(failures.get(route) ?? []), next])
        },
        webhookUrl(space) {
            const credentials = { key: `AIza-${space.split('/')[1]}`, token: `tok-${webhooks.size + 1}` }

            webhooks.set(space, credentials)
            return `${CHAT_API}/${space}/messages?key=${credentials.key}&token=${credentials.token}`
        },
        idToken: (claims, tokenOptions = {}) =>
            sign(
                tokenOptions.key === 'rogue' ? rogue : tokenOptions.key === 'chat' ? chatSystem : google,
                {
                    iss: 'https://accounts.google.com',
                    iat: seconds(),
                    exp: seconds() + 3600,
                    ...claims
                },
                tokenOptions
            ),
        systemToken: (claims = {}, tokenOptions = {}) =>
            sign(
                tokenOptions.key === 'rogue' ? rogue : tokenOptions.key === 'google' ? google : chatSystem,
                {
                    iss: CHAT_SYSTEM_SIGNER,
                    aud: projectNumber,
                    iat: seconds(),
                    exp: seconds() + 3600,
                    ...claims
                },
                tokenOptions
            ),
        request: (body, token) => ({
            method: 'POST',
            url: new URL(options.hookUrl),
            headers: new Headers({
                'content-type': 'application/json',
                ...(token !== undefined && { authorization: `Bearer ${token}` })
            }),
            body: async () => new TextEncoder().encode(JSON.stringify(body)),
            receivedAt: now()
        }),
        addonEvent(kind, event = {}) {
            const space = { name: event.space ?? defaultSpace, spaceType: 'SPACE' }
            const message = { name: event.message ?? `${space.name}/messages/m1`, space }
            const payload = {
                button: { buttonClickedPayload: { message, space } },
                message: {
                    messagePayload: {
                        message: {
                            ...message,
                            text: event.text ?? '@Grant status',
                            argumentText: event.text ?? ' status'
                        },
                        space
                    }
                },
                added: {
                    addedToSpacePayload: { space, ...(event.interactionAdd && { interactionAdd: true }) }
                },
                command: {
                    appCommandPayload: {
                        message: { ...message, text: event.text ?? '/status' },
                        space,
                        appCommandMetadata: { appCommandId: '1', appCommandType: 'SLASH_COMMAND' }
                    }
                }
            }[kind]

            return {
                commonEventObject: {
                    hostApp: 'CHAT',
                    ...(event.parameters && { parameters: event.parameters })
                },
                authorizationEventObject: { ...(event.userIdToken && { userIdToken: event.userIdToken }) },
                chat: { user: event.user ?? user, eventTime: now().toISOString(), ...payload }
            }
        },
        chatAppEvent(type, event = {}) {
            const space = { name: event.space ?? defaultSpace, type: 'ROOM' }

            return {
                type,
                eventTime: now().toISOString(),
                user: event.user ?? user,
                space,
                ...(type !== 'REMOVED_FROM_SPACE' && {
                    message: {
                        name: event.message ?? `${space.name}/messages/m1`,
                        text: event.text ?? '@Grant status',
                        argumentText: event.text ?? ' status'
                    }
                }),
                ...(type === 'CARD_CLICKED' && {
                    action: {
                        actionMethodName: 'grant',
                        parameters: Object.entries(event.parameters ?? {}).map(([key, value]) => ({
                            key,
                            value
                        }))
                    },
                    common: { parameters: event.parameters ?? {} }
                })
            }
        }
    }
}
