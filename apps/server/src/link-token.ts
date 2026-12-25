// SPDX-License-Identifier: Apache-2.0
// The signed link from chat to Grant's confirm page (08 §10.2, D-08.8): what was pressed, as ids only, signed
// with the `link` subkey of GRANT_MASTER_KEY. A link says what to show. Whoever opens it still signs in, and
// the confirm goes through the same route as any other run.

import { createHmac, timingSafeEqual } from 'node:crypto'
import { slug } from '@grantgate/config-model'
import type { Clock, IdGenerator } from '@grantgate/core'
import { z } from 'zod'
import { deriveSubkeys } from './keys.ts'

/** How long a link opens the confirm page (D-28). */
export const LINK_TTL_MS = 24 * 60 * 60 * 1000
/** Far more than a link of ids takes: anything longer is not one of Grant's, and is not hashed. */
const MAX_TOKEN_LENGTH = 2048

const claims = z.strictObject({
    v: z.literal(1),
    org: z.uuid(),
    project: z.uuid(),
    release: z.uuid(),
    revision: z.int().min(1),
    action: slug,
    environment: slug.nullable(),
    id: z.uuid(),
    /** Seconds since the epoch; the link has ended from this second on. */
    exp: z.int().positive()
})

/** What a button was pressed for. */
export interface LinkSubject {
    orgId: string
    projectId: string
    releaseId: string
    /** The release's revision the card showed. */
    releaseRevision: number
    actionId: string
    environmentId: string | null
}

export interface Link extends LinkSubject {
    /** The confirm's `Idempotency-Key`: one run per person and link. */
    id: string
    expiresAt: Date
}

export type LinkCheck =
    | { ok: true; link: Link }
    | { ok: false; reason: 'invalid' }
    | { ok: false; reason: 'expired'; link: Link }

export interface LinkTokens {
    sign(subject: LinkSubject): { token: string; link: Link }
    verify(token: string): LinkCheck
}

function payloadOf(body: string) {
    try {
        return claims.safeParse(JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))).data
    } catch {
        return undefined
    }
}

export function createLinkTokens(options: {
    masterKeys: readonly string[]
    clock: Clock
    ids: IdGenerator
}): LinkTokens {
    const [active, ...older] = deriveSubkeys(options.masterKeys, 'link')
    const mac = (subkey: string, body: string) =>
        Buffer.from(createHmac('sha256', Buffer.from(subkey, 'base64url')).update(body).digest('base64url'))

    return {
        sign(subject) {
            const id = options.ids.next()
            const exp = Math.floor((options.clock.now().getTime() + LINK_TTL_MS) / 1000)
            const body = Buffer.from(
                JSON.stringify({
                    v: 1,
                    org: subject.orgId,
                    project: subject.projectId,
                    release: subject.releaseId,
                    revision: subject.releaseRevision,
                    action: subject.actionId,
                    environment: subject.environmentId,
                    id,
                    exp
                } satisfies z.input<typeof claims>)
            ).toString('base64url')

            return {
                token: `${body}.${mac(active, body)}`,
                link: { ...subject, id, expiresAt: new Date(exp * 1000) }
            }
        },
        verify(token) {
            const invalid = { ok: false, reason: 'invalid' } as const
            const [body, signature, ...rest] = token.length > MAX_TOKEN_LENGTH ? [] : token.split('.')

            if (!body || !signature || rest.length > 0) return invalid

            // As text, so that only the very spelling that was signed passes: decoding would drop bits.
            const given = Buffer.from(signature)
            const signed = [active, ...older].some((subkey) => {
                const expected = mac(subkey, body)

                return expected.length === given.length && timingSafeEqual(expected, given)
            })
            // Nothing of the payload is read before its signature has passed.
            const payload = signed ? payloadOf(body) : undefined

            if (!payload) return invalid

            const link: Link = {
                orgId: payload.org,
                projectId: payload.project,
                releaseId: payload.release,
                releaseRevision: payload.revision,
                actionId: payload.action,
                environmentId: payload.environment,
                id: payload.id,
                expiresAt: new Date(payload.exp * 1000)
            }

            return options.clock.now() < link.expiresAt
                ? { ok: true, link }
                : { ok: false, reason: 'expired', link }
        }
    }
}
