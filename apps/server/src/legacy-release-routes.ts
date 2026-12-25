// SPDX-License-Identifier: Apache-2.0
// `POST /internal/release` (.plan/15 §7, 09 D-09.18, 13 D-13.11): pipelines that send the older release
// bot's payload. The secret is inside the body, so the body is read and parsed before anything can be
// checked, and nothing in it but `secret` is looked at until that has matched. No cookie is read.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { classifyAddress, parseAddress } from '@grantgate/connector-sdk'
import type { Clock } from '@grantgate/core'
import type { LegacyShimStore } from '@grantgate/db'
import { type Context, Hono } from 'hono'
import { describe } from './api-docs.ts'
import type { ClientIp } from './client-ip.ts'
import { logFields } from './error-text.ts'
import { BodyNotReceived, BodyTooLarge, boundedBody } from './hook-body.ts'
import {
    type Answer,
    BUSY,
    DEPLOY_RESULT_NOT_TAKEN,
    INTERNAL,
    INVALID_JSON,
    OFF,
    TOO_LARGE,
    TOO_MANY,
    TOO_SLOW,
    UNAUTHORIZED,
    UNKNOWN_KIND
} from './legacy-release-answers.ts'
import * as api from './legacy-release-routes.docs.ts'
import { clientKey, rateLimit } from './rate-limit.ts'
import type { SecretVault } from './secret-vault.ts'

/** The organization secret that pipelines send. */
export const LEGACY_SECRET_NAME = 'LEGACY_SHARED_SECRET'
/** As for an announcement: lists of changes are the bulk of it. */
export const MAX_LEGACY_BODY = 512 * 1024
/**
 * Bytes set aside for bodies at once, over all requests: what strangers can make the server keep. Counted in
 * bytes, not requests, so that connections that send nothing do not use it up.
 */
export const MAX_HELD_BYTES = 32 * MAX_LEGACY_BODY
/** One public address's part of that room, so that no one caller takes it all. */
export const MAX_HELD_PER_ADDRESS = 4 * MAX_LEGACY_BODY
/** For the whole body to arrive. */
const READ_TIMEOUT_MS = 10_000
/** Refused requests from one address that are logged and told why (13 §9). */
const REFUSED_PER_MINUTE = 30

interface RouteLog {
    info(fields: object, message: string): void
    warn(fields: object, message: string): void
    error(fields: object, message: string): void
}

export interface LegacyReleaseOptions {
    /** GRANT_LEGACY_SHIM_ORG: the URL name of the one organization served. Unset: the route is off. */
    organization: string | undefined
    store: Pick<LegacyShimStore, 'findOrganizationBySlug' | 'readOrgSecret'>
    vault: Pick<SecretVault, 'open'>
    clock: Clock
    clientIp: ClientIp
    log: RouteLog
    /** A `release-ready` whose secret matched: its fields, without the secret. */
    releaseReady(orgId: string, fields: Record<string, unknown>): Promise<Answer>
    /** The same for a `deploy-result`; absent where the process serves no run callbacks. */
    deployResult?(orgId: string, fields: Record<string, unknown>): Promise<Answer>
    timeoutMs?: number
    maxHeldBytes?: number
    maxHeldBytesPerAddress?: number
}

/** There is no room left for more of any body. */
class Busy extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The caller an address stands for, when it stands for one. A private or loopback address is as likely a
 * proxy in front of Grant, standing for everyone behind it: it has no share of its own, only the shared cap.
 */
function ownShare(address: string | null) {
    const parsed = address === null ? undefined : parseAddress(address)

    return address !== null && parsed && classifyAddress(parsed) === 'public' ? clientKey(address) : undefined
}

/** A field of the body as the log may hold it. */
const short = (value: unknown) => (typeof value === 'string' ? value.slice(0, 200) : undefined)

const send = (c: Context, { status, body, retryAfter }: Answer) =>
    c.json(body, status, retryAfter ? { 'retry-after': String(retryAfter) } : undefined)

export function legacyReleaseRoutes(options: LegacyReleaseOptions): Hono {
    const { store, vault, clock, clientIp, log } = options
    const maxHeld = options.maxHeldBytes ?? MAX_HELD_BYTES
    const maxShare = options.maxHeldBytesPerAddress ?? MAX_HELD_PER_ADDRESS
    const perMinute = () => rateLimit({ max: REFUSED_PER_MINUTE, windowMs: 60_000, clock })
    const refusals = perMinute()
    /** Lines about what Grant could not do itself, which anyone can bring about. */
    const faults = perMinute()
    const key = randomBytes(32)
    const digest = (value: string) => createHmac('sha256', key).update(value).digest()
    let held = 0
    const heldBy = new Map<string, number>()
    const app = new Hono()

    /** Counts `bytes` more, or with a negative number less, to the whole and to the caller's share. */
    function hold(share: string | undefined, bytes: number) {
        held += bytes

        if (share === undefined) return

        const mine = (heldBy.get(share) ?? 0) + bytes

        if (mine > 0) heldBy.set(share, mine)
        else heldBy.delete(share)
    }

    /**
     * Every request is checked, whatever came before it from its address: behind one proxy, the pipelines
     * share an address with everyone. Past the limit a refusal is only cheaper to give: 429, no log line.
     */
    function refuse(c: Context, address: string, answer: Answer, reason: string) {
        if (!refusals.take(address)) return send(c, TOO_MANY)

        log.warn({ reason }, 'refused a request to the older release route')

        if (refusals.spent(address)) {
            log.warn(
                { reason },
                'further refusals from this address are answered without a log line for a minute'
            )
        }

        return send(c, answer)
    }

    /** The organization's secret as callers must send it, or why nothing they send can match. */
    async function expectedSecret(orgId: string) {
        const stored = await store.readOrgSecret({ orgId }, LEGACY_SECRET_NAME)

        if (!stored) return { reason: 'no_secret_stored' }

        try {
            return { value: vault.open({ orgId, secretId: stored.id, version: stored.version }, stored) }
        } catch (error) {
            if (faults.take('secret')) {
                log.error(
                    { orgId, ...logFields(error) },
                    'the secret of the older release route cannot be opened'
                )
            }

            return { reason: 'secret_unreadable' }
        }
    }

    /** Digests of one length under a key of this process: neither length nor content shows in the time. */
    const matches = (given: unknown, expected: string) =>
        typeof given === 'string' && timingSafeEqual(digest(given), digest(expected))

    /**
     * Parses and checks the body in one go. A parsed body is many times its size, so none that is refused
     * outlives this call's first step, and none is kept across a wait before its secret has matched.
     */
    async function judge(
        c: Context,
        orgId: string,
        address: string,
        text: string,
        expected: Awaited<ReturnType<typeof expectedSecret>>
    ) {
        let parsed: unknown

        try {
            parsed = JSON.parse(text)
        } catch {
            return refuse(c, address, INVALID_JSON, 'invalid_json')
        }

        const { secret: given, ...fields } = isRecord(parsed) ? parsed : {}

        if (expected.value === undefined) return refuse(c, address, UNAUTHORIZED, expected.reason)
        if (!matches(given, expected.value)) return refuse(c, address, UNAUTHORIZED, 'secret_mismatch')

        const used = {
            orgId,
            repository: short(fields.repository),
            tag: short(fields.release_tag),
            kind: short(fields.kind)
        }
        let answer: Answer

        try {
            answer =
                fields.kind === 'release-ready'
                    ? await options.releaseReady(orgId, fields)
                    : fields.kind === 'deploy-result'
                      ? ((await options.deployResult?.(orgId, fields)) ?? DEPLOY_RESULT_NOT_TAKEN)
                      : UNKNOWN_KIND
        } catch (error) {
            log.error({ ...used, ...logFields(error) }, 'the older release route failed')
            answer = INTERNAL
        }

        log.info(
            { event: 'legacy_shim.used', ...used, outcome: answer.outcome, status: answer.status },
            'legacy_shim.used'
        )

        return send(c, answer)
    }

    app.post('/release', describe(api.announce, api.body))
    app.post('/release', async (c) => {
        const source = clientIp(c)
        const address = source ?? 'unknown'
        const share = ownShare(source)
        let bytes = 0

        try {
            const slug = options.organization
            const orgId = slug ? await store.findOrganizationBySlug(slug) : undefined

            if (!orgId) return send(c, OFF)

            const signal = AbortSignal.any([
                c.req.raw.signal,
                AbortSignal.timeout(options.timeoutMs ?? READ_TIMEOUT_MS)
            ])
            const read = boundedBody(c.req.raw, signal, undefined, {
                max: MAX_LEGACY_BODY,
                take(size) {
                    const mine = share === undefined ? 0 : (heldBy.get(share) ?? 0) + size

                    if (held + size > maxHeld || mine > maxShare) throw new Busy()

                    hold(share, size)
                    bytes += size
                }
            })
            const body = await read()
            // Read before the body is parsed: see `judge`.
            const expected = await expectedSecret(orgId)

            return await judge(c, orgId, address, new TextDecoder().decode(body), expected)
        } catch (error) {
            if (error instanceof BodyTooLarge) return refuse(c, address, TOO_LARGE, 'too_large')

            if (error instanceof BodyNotReceived) {
                return error.byDeadline
                    ? refuse(c, address, TOO_SLOW, 'body_too_slow')
                    : refuse(c, address, INVALID_JSON, 'body_not_received')
            }

            if (error instanceof Busy) {
                if (faults.take('busy')) {
                    log.warn({}, 'too much is being read for the older release route; a request was refused')
                }

                return send(c, BUSY)
            }

            if (faults.take('internal')) log.error(logFields(error), 'the older release route failed')

            return send(c, INTERNAL)
        } finally {
            hold(share, -bytes)
        }
    })

    return app
}
