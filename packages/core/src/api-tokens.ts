// SPDX-License-Identifier: Apache-2.0
// API tokens (.plan/12 §7, D-12.27): issuing a project's CI token and authenticating any API token.

import { CI_TOKEN_SCOPES, type CiTokenScope, type Permission } from '@grantgate/config-model'
import type { ApiTokenRecord, ApiTokenRepository, ApiTokens, Clock, IdGenerator } from './ports.ts'
import { hasUnsafeChars } from './release-type.ts'

const DAY_MS = 24 * 60 * 60 * 1000

/** Days a token lives unless told otherwise, and at most (12 §7.1). */
export const API_TOKEN_DAYS = { default: 90, max: 365 } as const
export const API_TOKEN_NAME_MAX = 100
/** A token's last use is written at most this often (12 §7.2). */
export const API_TOKEN_TOUCH_MS = 60_000

export interface ApiTokenPorts {
    apiTokens: ApiTokenRepository
    tokens: ApiTokens
    clock: Clock
}

export interface ApiTokenError {
    code: 'auth.unauthenticated' | 'validation.failed'
    status: 401 | 422
    message: string
    hint?: string
    details?: { issues: Array<{ field: 'name' | 'scopes' | 'expiresInDays'; message: string }> }
}

export interface IssueCiTokenInput {
    orgId: string
    projectId: string
    name: string
    /** Default `release.create` alone. */
    scopes?: readonly string[]
    /** Default 90, at most 365. */
    expiresInDays?: number
    /** The user creating it. */
    createdBy: string
}

/** Issues a project CI token (`grant_ci_`). The token itself is returned once and never stored. */
export async function issueCiToken(
    ports: ApiTokenPorts & { ids: IdGenerator },
    input: IssueCiTokenInput
): Promise<{ ok: true; token: string; record: ApiTokenRecord } | { ok: false; error: ApiTokenError }> {
    const issues: NonNullable<ApiTokenError['details']>['issues'] = []
    const name = input.name.trim()
    const scopes = [...new Set(input.scopes ?? ['release.create'])]
    const days = input.expiresInDays ?? API_TOKEN_DAYS.default

    if (name === '' || name.length > API_TOKEN_NAME_MAX || hasUnsafeChars(name)) {
        issues.push({
            field: 'name',
            message: `The name must be 1 to ${API_TOKEN_NAME_MAX} characters, without control characters, such as "release pipeline".`
        })
    }

    const unknown = scopes.filter((scope) => !(CI_TOKEN_SCOPES as readonly string[]).includes(scope))

    if (scopes.length === 0 || unknown.length > 0) {
        issues.push({
            field: 'scopes',
            message: `A CI token can have ${CI_TOKEN_SCOPES.join(' and ')}${
                unknown.length > 0 ? `, not ${unknown.join(', ')}` : ', and needs at least one'
            }.`
        })
    }

    if (!Number.isInteger(days) || days < 1 || days > API_TOKEN_DAYS.max) {
        issues.push({
            field: 'expiresInDays',
            message: `A token lasts 1 to ${API_TOKEN_DAYS.max} whole days.`
        })
    }

    if (issues.length > 0) {
        return {
            ok: false,
            error: {
                code: 'validation.failed',
                status: 422,
                message: issues.map((issue) => issue.message).join(' '),
                hint: 'Fix the fields listed and create the token again.',
                details: { issues }
            }
        }
    }

    const now = ports.clock.now()
    const issued = await ports.tokens.issue('ci')
    const record: ApiTokenRecord = {
        id: ports.ids.next(),
        orgId: input.orgId,
        kind: 'ci',
        projectId: input.projectId,
        userId: null,
        name,
        prefix: issued.prefix,
        last4: issued.last4,
        scopes: scopes as CiTokenScope[],
        source: 'manual',
        expiresAt: new Date(now.getTime() + days * DAY_MS),
        lastUsedAt: null,
        lastUsedIp: null,
        revokedAt: null,
        createdBy: input.createdBy,
        createdAt: now
    }

    await ports.apiTokens.createApiToken({ ...record, hash: issued.hash })
    return { ok: true, token: issued.token, record }
}

const unauthenticated: ApiTokenError = {
    code: 'auth.unauthenticated',
    status: 401,
    message: 'The API token is not valid: it is mistyped, revoked or expired.',
    hint: 'Create a new token in Grant and send it as "Authorization: Bearer grant_ci_…".'
}

/**
 * The token a request presents, if it is a live API token. A mistyped, unknown, revoked and expired token
 * all get the same answer, so the answer does not say which tokens exist.
 */
export async function authenticateApiToken(
    ports: ApiTokenPorts,
    token: string,
    ip: string | null
): Promise<{ ok: true; token: ApiTokenRecord } | { ok: false; error: ApiTokenError }> {
    // Hashed whatever its shape, so a malformed token takes as long as a real lookup.
    const hash = await ports.tokens.hash(token)
    const found = ports.tokens.kindOf(token) ? await ports.apiTokens.findApiTokenByHash(hash) : undefined
    const now = ports.clock.now()

    if (!found || found.revokedAt !== null || found.expiresAt.getTime() <= now.getTime()) {
        return { ok: false, error: unauthenticated }
    }

    if (found.lastUsedAt === null || now.getTime() - found.lastUsedAt.getTime() >= API_TOKEN_TOUCH_MS) {
        await ports.apiTokens.touchApiToken(found.id, {
            at: now,
            ip,
            since: new Date(now.getTime() - API_TOKEN_TOUCH_MS)
        })
    }

    return { ok: true, token: found }
}

/** The token may do `permission` (12 §7.3): its scopes are all it can do. */
export const tokenAllows = (token: ApiTokenRecord, permission: Permission) =>
    token.scopes.includes(permission)
