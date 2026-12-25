// SPDX-License-Identifier: Apache-2.0
// Checks the bearer token on every request from Google Chat before the body is read (.plan/11 §20.3,
// BH-18). Add-ons and apps with an endpoint-URL audience get a Google-signed OIDC ID token for the
// signer's email; apps with a project-number audience get a JWT the Chat system account signs itself.

import {
    type ConnectorContext,
    ConnectorError,
    decodeJwt,
    type InboundRequest,
    type Kv,
    sha256,
    toHex,
    type VerifyResult,
    verifyRs256
} from '@grantgate/connector-sdk'
import type { GoogleChatConfig } from './config.ts'

export const GOOGLE_OIDC_CERTS = 'https://www.googleapis.com/oauth2/v3/certs'
const OIDC_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com'])
const SKEW_SECONDS = 60
const JWKS_TTL_SECONDS = 3600
/**
 * Well under the 10 s a request from Chat is given, so that keys which never come are remembered as an
 * outage: a fetch cut off by the request's own time says nothing of Google and is not remembered.
 */
const JWKS_TIMEOUT_MS = 4_000
/** A token with an unknown `kid` refetches the keys, but not more often than this (key rotation). */
const REFETCH_AFTER_MS = 5 * 60_000

interface CachedKeys {
    keys: Array<JsonWebKey & { kid?: string }>
    fetchedAt: number
}

/** The signer is one of two fixed shapes (config.ts), so it goes into the path as written. */
const jwksUrl = (signer: string) => `https://www.googleapis.com/service_accounts/v1/jwk/${signer}`

/** After a failed fetch, requests answer `unavailable` for this long without asking Google again. */
const FAILURE_TTL_SECONDS = 30

const unavailable = () =>
    new ConnectorError(
        'unavailable',
        'Grant could not load Google’s signing keys, so it cannot check requests from Google Chat yet.',
        {
            retryable: true,
            sentToProvider: 'no',
            hint: 'It tries again shortly; check that Grant can reach www.googleapis.com.'
        }
    )

/**
 * One fetch per key set and per kv at a time: requests of the same connection that arrive while it runs
 * wait for it. Whether a failure says anything about Google is decided by the starter's own signal, not
 * by the error's code: a caller's deadline can surface as `timeout` as well as `cancelled`.
 */
const inFlight = new WeakMap<Kv, Map<string, { promise: Promise<CachedKeys>; signal: AbortSignal }>>()

/** Only RSA signing keys for RS256 with a `kid`: anything else is left out, never cached to shadow one. */
const usableKeys = (keys: unknown[]): CachedKeys['keys'] =>
    keys.filter((key): key is JsonWebKey & { kid: string } => {
        if (!key || typeof key !== 'object') {
            return false
        }

        const { kid, kty, use, alg } = key as Record<string, unknown>

        return (
            typeof kid === 'string' &&
            kty === 'RSA' &&
            (use === undefined || use === 'sig') &&
            (alg === undefined || alg === 'RS256')
        )
    })

function fetchKeys(ctx: ConnectorContext, url: string): Promise<CachedKeys> {
    let running = inFlight.get(ctx.kv)

    if (!running) {
        running = new Map()
        inFlight.set(ctx.kv, running)
    }

    const joined = running.get(url)

    if (joined) {
        // The starter gave up, not Google: a request whose own signal is fine fetches again.
        return joined.promise.catch((error: unknown) =>
            joined.signal.aborted && !ctx.signal.aborted ? fetchKeys(ctx, url) : Promise.reject(error)
        )
    }

    const fetching = (async () => {
        // A recent failure is remembered, so a stream of requests cannot make Grant call Google each time.
        if (await ctx.kv.get<boolean>(`google_chat:jwks-failed:${url}`)) {
            throw unavailable()
        }

        try {
            const response = await ctx.http(url, {
                operation: 'google_chat.jwks',
                signal: ctx.signal,
                timeoutMs: JWKS_TIMEOUT_MS
            })
            const body = response.ok
                ? ((await response.json().catch(() => undefined)) as { keys?: unknown } | undefined)
                : undefined
            const keys = body && Array.isArray(body.keys) ? usableKeys(body.keys) : []

            // No usable key is a failed load (a proxy's empty answer), not a set to refuse tokens with.
            if (keys.length === 0) {
                throw unavailable()
            }

            const cached = { keys, fetchedAt: ctx.clock.now().getTime() }

            await ctx.kv.set(`google_chat:jwks:${url}`, cached, JWKS_TTL_SECONDS)
            return cached
        } catch (error) {
            // The caller's own signal stopped it (cancelled, or its deadline as `timeout`): not Google.
            if (!ctx.signal.aborted) {
                await ctx.kv.set(`google_chat:jwks-failed:${url}`, true, FAILURE_TTL_SECONDS)
            }

            throw error
        }
    })().finally(() => running.delete(url))

    running.set(url, { promise: fetching, signal: ctx.signal })
    return fetching
}

/** The key with `kid` from the set at `url`, refetching once if it is newer than the cached set. */
async function findKey(ctx: ConnectorContext, url: string, kid: string): Promise<JsonWebKey | undefined> {
    let cached = (await ctx.kv.get<CachedKeys>(`google_chat:jwks:${url}`)) ?? (await fetchKeys(ctx, url))
    let key = cached.keys.find((candidate) => candidate.kid === kid)

    if (!key && ctx.clock.now().getTime() - cached.fetchedAt >= REFETCH_AFTER_MS) {
        cached = await fetchKeys(ctx, url)
        key = cached.keys.find((candidate) => candidate.kid === kid)
    }

    return key
}

type Failure = Extract<VerifyResult, { ok: false }>['reason']

export interface VerifiedToken {
    claims: Record<string, unknown>
}

/**
 * A Google-signed OIDC ID token, checked for signature, issuer and time. The caller checks whose it is
 * (`email`) and for whom (`aud`).
 */
export async function verifyIdToken(
    ctx: ConnectorContext,
    token: string
): Promise<{ ok: true; claims: Record<string, unknown> } | { ok: false; reason: Failure }> {
    return verifyToken(
        ctx,
        token,
        () => GOOGLE_OIDC_CERTS,
        (claims) => OIDC_ISSUERS.has(String(claims.iss))
    )
}

async function verifyToken(
    ctx: ConnectorContext,
    token: string,
    keysFor: (claims: Record<string, unknown>) => string,
    issuerOk: (claims: Record<string, unknown>) => boolean
): Promise<{ ok: true; claims: Record<string, unknown> } | { ok: false; reason: Failure }> {
    const jwt = decodeJwt(token)

    if (jwt?.header.alg !== 'RS256' || typeof jwt.header.kid !== 'string') {
        return { ok: false, reason: 'bad_signature' }
    }

    // The issuer only picks which key set to look in; nothing is trusted until the signature checks.
    const key = await findKey(ctx, keysFor(jwt.claims), jwt.header.kid)

    if (!key) {
        return { ok: false, reason: 'unknown_key' }
    }

    if (!(await verifyRs256(key, jwt.signingInput, jwt.signature))) {
        return { ok: false, reason: 'bad_signature' }
    }

    if (!issuerOk(jwt.claims)) {
        return { ok: false, reason: 'wrong_signer' }
    }

    const { exp, iat } = jwt.claims
    const now = Math.floor(ctx.clock.now().getTime() / 1000)

    if (
        typeof exp !== 'number' ||
        exp + SKEW_SECONDS <= now ||
        (typeof iat === 'number' && iat > now + SKEW_SECONDS)
    ) {
        return { ok: false, reason: 'stale' }
    }

    return { ok: true, claims: jwt.claims }
}

/** VerifyResult for a request from Chat; logs one line with what to fix when it fails (20.3). */
export async function verifyChatRequest(
    ctx: ConnectorContext,
    config: GoogleChatConfig,
    request: InboundRequest
): Promise<VerifyResult> {
    const header = request.headers.get('authorization') ?? ''
    const token = /^Bearer\s+(\S+)$/i.exec(header)?.[1]

    if (!token) {
        return { ok: false, reason: 'missing_signature' }
    }

    // A plain Chat app: only the JWT the Chat system account signs itself, for the project number.
    // An add-on: only Google's OIDC ID token for the add-on's own service agent (D-11.22, D-11.26).
    const chatApp = config.registration === 'chat_app'
    let result: Awaited<ReturnType<typeof verifyToken>>

    try {
        result = await verifyToken(
            ctx,
            token,
            () => (chatApp ? jwksUrl(config.signer) : GOOGLE_OIDC_CERTS),
            (claims) =>
                chatApp
                    ? claims.iss === config.signer
                    : OIDC_ISSUERS.has(String(claims.iss)) &&
                      claims.email === config.signer &&
                      claims.email_verified === true
        )
    } catch (error) {
        // Only a failure to load Google's keys is `unavailable`; anything else is a bug and surfaces.
        if (!(error instanceof ConnectorError)) {
            throw error
        }

        // Nothing is trusted, and Chat may retry (503, not 401). The code tells an outage from a caller
        // that hung up or Grant's own egress policy.
        ctx.log.warn(
            ctx.signal.aborted
                ? 'Stopped checking a Google Chat request: the request was cancelled'
                : 'Could not check a Google Chat request: the signing keys could not be loaded',
            { code: error.code, error: error.message }
        )
        return { ok: false, reason: 'unavailable' }
    }

    const claims = decodeJwt(token)?.claims ?? {}
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
    const reason: Failure | undefined = !result.ok
        ? result.reason
        : audiences.some((aud) => typeof aud === 'string' && config.audiences.includes(aud))
          ? undefined
          : 'wrong_audience'

    if (reason) {
        // The token's own claims, never the token: they say which setting does not match (20.3).
        ctx.log.warn('Rejected a request that did not come from Google Chat as configured', {
            reason,
            kid: decodeJwt(token)?.header.kid,
            iss: claims.iss,
            aud: claims.aud,
            email: claims.email,
            expected: { signer: config.signer, audiences: config.audiences }
        })
        return { ok: false, reason }
    }

    return {
        ok: true,
        deliveryId: await deliveryIdOf(await request.body()),
        credentialId: `sha256:${toHex(await sha256(token))}`
    }
}

/**
 * Chat sends no delivery id, so it is the hash of the event without `authorizationEventObject`: the
 * tokens in it may be new on a retried delivery, and the same press must still be the same delivery.
 * Read only after the request's token has been checked.
 */
async function deliveryIdOf(rawBody: Uint8Array): Promise<string> {
    let stable: Uint8Array | string = rawBody

    try {
        const event = JSON.parse(new TextDecoder().decode(rawBody)) as unknown

        if (event && typeof event === 'object' && !Array.isArray(event)) {
            const { authorizationEventObject: _tokens, ...rest } = event as Record<string, unknown>

            stable = JSON.stringify(rest)
        }
    } catch {
        // Not JSON: parse refuses it; the raw bytes still name this delivery.
    }

    return `sha256:${toHex(await sha256(stable))}`
}
