// SPDX-License-Identifier: Apache-2.0
// API tokens (.plan/12 §7, D-12.27): issuing a project's CI token and authenticating any API token.

import { CI_TOKEN_SCOPES, type CiTokenScope, type Permission } from '@grantgate/config-model'
import { said, type Words } from '@grantgate/words'
import type {
    ApiTokenKind,
    ApiTokenRecord,
    ApiTokenRepository,
    ApiTokens,
    Clock,
    IdGenerator
} from './ports.ts'
import { hasHiddenChars } from './release-type.ts'

const DAY_MS = 24 * 60 * 60 * 1000

/** Days a token lives unless told otherwise, and at most (12 §7.1). */
export const API_TOKEN_DAYS = { default: 90, max: 365 } as const
export const API_TOKEN_NAME_MAX = 100
/** A token's last use is written at most this often (12 §7.2). */
export const API_TOKEN_TOUCH_MS = 60_000
/** Why no token is given `action.run` yet: no route takes it from one, as a person starts a run. */
const NO_ACTION_RUN =
    'A CI token cannot be given action.run yet: starting a run takes a signed-in person. Announce the release with the token (release.create) and have a person press the button.'

export interface ApiTokenPorts {
    apiTokens: ApiTokenRepository
    tokens: ApiTokens
    clock: Clock
    /** Recording a token's use failed; the request goes on, since the token was valid (log it). */
    onTouchFailed?: (error: unknown) => void
}

export interface ApiTokenError {
    code: 'auth.unauthenticated' | 'validation.failed'
    status: 401 | 422
    message: string
    hint?: string
    /** Names `message`, where the fields that are wrong are ones a person types. */
    words?: Words
    details?: { issues: Array<{ field: 'name' | 'scopes' | 'expiresInDays'; message: string }> }
}

type Issues = NonNullable<ApiTokenError['details']>['issues']

/** What names the sentences of a name and a number of days that are wrong. A scope's have none. */
function tokenWords(issues: Issues, detail: string): Words | undefined {
    const [first, second] = issues.map((issue) => issue.field)
    const name = { max: API_TOKEN_NAME_MAX }
    const days = { max: API_TOKEN_DAYS.max }

    if (first === 'name' && second === undefined) {
        return said('token.invalid.name', { params: name, detail }).words
    }
    if (first === 'expiresInDays') return said('token.invalid.days', { params: days, detail }).words
    if (first === 'name' && second === 'expiresInDays') {
        const params = { nameMax: name.max, daysMax: days.max }

        return said('token.invalid.both', { params, detail }).words
    }

    return undefined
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

    if (name === '' || name.length > API_TOKEN_NAME_MAX || hasHiddenChars(name)) {
        issues.push({
            field: 'name',
            message: `The name must be 1 to ${API_TOKEN_NAME_MAX} characters, without control or invisible formatting characters, such as "release pipeline".`
        })
    }

    const unknown = scopes.filter((scope) => !(CI_TOKEN_SCOPES as readonly string[]).includes(scope))

    if (scopes.includes('action.run')) {
        issues.push({ field: 'scopes', message: NO_ACTION_RUN })
    }

    if (scopes.length === 0 || unknown.length > 0) {
        const wrong = unknown.length > 0 ? `not ${unknown.join(', ')}` : 'and needs it'

        issues.push({ field: 'scopes', message: `A CI token can have release.create, ${wrong}.` })
    }

    if (!Number.isInteger(days) || days < 1 || days > API_TOKEN_DAYS.max) {
        issues.push({
            field: 'expiresInDays',
            message: `A token lasts 1 to ${API_TOKEN_DAYS.max} whole days.`
        })
    }

    if (issues.length > 0) {
        const message = issues.map((issue) => issue.message).join(' ')
        const words = tokenWords(issues, message)

        return {
            ok: false,
            error: {
                code: 'validation.failed',
                status: 422,
                message,
                hint: 'Fix the fields listed and create the token again.',
                ...(words && { words }),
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
 * The token a request presents, if it is a live API token of one of `kinds`. A mistyped, unknown, revoked
 * and expired token all get the same answer, so the answer does not say which tokens exist. A token of a
 * kind the route does not take is told so before it is looked up, and its use is not recorded.
 */
export async function authenticateApiToken(
    ports: ApiTokenPorts,
    token: string,
    { ip, kinds }: { ip: string | null; kinds: readonly ApiTokenKind[] }
): Promise<{ ok: true; token: ApiTokenRecord } | { ok: false; error: ApiTokenError }> {
    const kind = ports.tokens.kindOf(token)

    if (kind !== null && !kinds.includes(kind)) {
        return {
            ok: false,
            error: {
                code: 'auth.unauthenticated',
                status: 401,
                message: `A ${kind === 'pat' ? 'personal' : 'project CI'} token is not taken here.`,
                hint: `Send a ${kinds.map((each) => `grant_${each}_`).join(' or ')} token instead.`
            }
        }
    }

    // Only a token of the right shape is looked up. Its shape and checksum are public (anyone can compute
    // them), so the shorter answer for a malformed one says nothing about which tokens exist.
    const found = kind ? await ports.apiTokens.findApiTokenByHash(await ports.tokens.hash(token)) : undefined
    const now = ports.clock.now()

    if (!found || found.revokedAt !== null || found.expiresAt.getTime() <= now.getTime()) {
        return { ok: false, error: unauthenticated }
    }

    // A use recorded at or before `since` (a minute ago) is old enough to record this one; the store
    // compares the same way.
    const since = new Date(now.getTime() - API_TOKEN_TOUCH_MS)

    if (found.lastUsedAt === null || found.lastUsedAt.getTime() <= since.getTime()) {
        try {
            await ports.apiTokens.touchApiToken(found.id, { at: now, ip, since })
        } catch (error) {
            ports.onTouchFailed?.(error)
        }
    }

    return { ok: true, token: found }
}

/** The token may do `permission` (12 §7.3): its scopes are all it can do. */
export const tokenAllows = (token: ApiTokenRecord, permission: Permission) =>
    token.scopes.includes(permission)
