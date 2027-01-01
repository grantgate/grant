// SPDX-License-Identifier: Apache-2.0
// Better Auth wired the way .plan/12 asks: no passwords (D-12.1), login with GitHub, Google or any OIDC
// provider (ID tokens verified against the provider's JWKS, PKCE always), passkeys, organizations with
// teams (D-10, D-10.13), `auth_` tables with UUIDv7 ids (D-10.1), no implicit account linking by email
// (§4.3), and the session rules of §5. It runs on Node and on Workers (with `nodejs_compat`).

import { AsyncLocalStorage } from 'node:async_hooks'
import { passkey } from '@better-auth/passkey'
import type { ProjectRole } from '@grantgate/config-model'
import type { Clock, IdGenerator } from '@grantgate/core'
import { uuidv7Generator } from '@grantgate/core'
import { said } from '@grantgate/words'
import { betterAuth } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import { genericOAuth, organization } from 'better-auth/plugins'
import { type AuthCaller, MAX_USER_AGENT } from './caller.ts'
import {
    CLOSED_INVITATION_PATHS,
    INVITATION_SECONDS,
    type Invitations,
    invitations,
    mayGive
} from './invitations.ts'
import { type OrgMember, orgMembers } from './members.ts'
import { keepingAnOwner } from './owner-guard.ts'
import { passkeyRules } from './passkey-rules.ts'
import { passkeyProofOf, passkeySessions, signedIn } from './passkey-session.ts'
import { roleStepUp } from './role-step-up.ts'
import { safeLogLine } from './safe-log.ts'
import { refuseAnotherViewer, VIEWER_HEADER } from './session-viewer.ts'

/** A project where a member held roles in force, and those roles. */
export interface MemberProjectRoles {
    projectId: string
    roles: readonly ProjectRole[]
}

/** Whose project roles a write took away, and in which projects, with the roles they held. */
export interface MemberRoles {
    organizationId: string
    userId: string
    projects: MemberProjectRoles[]
}

/** A member who is gone, the role they held, and the project roles that went with them. */
export interface MemberRemovalResult extends MemberRoles {
    role: string
}

/** The member row as written, the role it held before, and whether the stored role changed. */
export interface MemberRoleWrite {
    member: object
    before: string
    changed: boolean
}

/** The database side, as `@grantgate/db` exposes it on `Store.authDatabase`. */
export interface AuthDatabase {
    db: unknown
    provider: 'sqlite' | 'pg'
    schema: Record<string, unknown>
    /**
     * Adding, removing and lowering members (12 §11.1): their project roles begin and end with them, and an
     * organization keeps an owner. `on` is `db` or a transaction opened on it, which the writes are then
     * part of.
     */
    memberWrites(on: unknown): {
        add(
            member: { id: string; organizationId: string; userId: string; role: string; createdAt: Date },
            now: Date
        ): Promise<MemberRoles>
        remove(memberId: string, now: Date): Promise<MemberRemovalResult | 'last_owner' | null>
        setRole(memberId: string, role: string): Promise<MemberRoleWrite | 'last_owner' | null>
    }
}

export interface OidcProvider {
    /** Used in callback URLs: `/api/auth/callback/{id}`. */
    id: string
    discoveryUrl: string
    clientId: string
    clientSecret: string
    scopes?: string[]
}

export interface AuthConfig {
    database: AuthDatabase
    /** GRANT_BASE_URL; https makes the session cookie `__Host-grant_session`. */
    baseURL: string
    /** Signs cookies and state and encrypts provider tokens; derive it from GRANT_MASTER_KEY. */
    secret: string
    github?: { clientId: string; clientSecret: string }
    google?: { clientId: string; clientSecret: string }
    oidc?: OidcProvider[]
    /** Passkey sign-in and registration (GRANT_AUTH_PASSKEY); off removes the routes. Default on. */
    passkey?: boolean
    /** Why browsers cannot use a passkey at `baseURL`, for a step-up refusal to say. */
    passkeyProblem?: string
    /** Who may create organizations (instance setting, 12 §3.2); nobody unless given. */
    canCreateOrganization?: (user: {
        id: string
        email: string
        isInstanceAdmin: boolean
    }) => boolean | Promise<boolean>
    /** Organization size limits (D-12.21). */
    limits?: { membersPerOrganization?: number; pendingInvitations?: number }
    /** A project role that went with a member, or was left from before they became one. */
    onRolesTaken?(
        taken: {
            organizationId: string
            userId: string
            projectId: string
            /** Every role they held in that project, before the write took them. */
            roles: readonly ProjectRole[]
            /** The person who removed them or left; null where no request of theirs did it. */
            actor: string | null
        } & AuthCaller
    ): void
    /** A member who is gone, with the role they held. */
    onMemberRemoved?(
        removed: {
            organizationId: string
            userId: string
            role: string
            actor: string | null
        } & AuthCaller
    ): void
    /** A member's stored organization role changed. */
    onMemberRoleChanged?(
        change: {
            organizationId: string
            userId: string
            before: string
            after: string
            actor: string | null
        } & AuthCaller
    ): void
    /**
     * Requests per client per window on /api/auth/* (default 100 per 60 seconds). Sign-in with a provider
     * stays at 3 per 10 seconds, with a passkey at 20. `false` turns it off, for tests only.
     */
    rateLimit?: false | { windowSeconds: number; max: number }
    ids?: IdGenerator
    clock?: Clock
    /**
     * Sign-in's log lines, routed to Grant's logger (13). `message` quotes nothing but configuration and
     * allowed codes. `details` are what was thrown: their messages can quote bound values, so write only
     * class names and codes. Defaults to the console, with the message alone.
     */
    log?: (
        level: 'debug' | 'info' | 'success' | 'warn' | 'error',
        message: string,
        ...details: unknown[]
    ) => void
}

const DAY = 24 * 60 * 60

/** Session lifetimes from 12 §5.2. */
export const SESSION = {
    idleSeconds: 7 * DAY,
    refreshSeconds: DAY,
    freshSeconds: 5 * 60,
    absoluteSeconds: 30 * DAY
} as const

export const ORGANIZATION_LIMITS = { membersPerOrganization: 10_000, pendingInvitations: 1_000 } as const

/** Set inside `handler` from the address the server resolved; any copy a client sends is removed. */
export const CLIENT_IP_HEADER = 'x-grant-client-ip'

/** What the library says of an organization's last owner, in its own check and in the guard of the members. */
const LAST_OWNER: Record<string, 'auth.last_owner.leave' | 'auth.last_owner.role'> = {
    YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER: 'auth.last_owner.leave',
    YOU_CANNOT_LEAVE_THE_ORGANIZATION_WITHOUT_AN_OWNER: 'auth.last_owner.role'
}

/** Names that refusal, so that a page can say it in another language. */
function nameOwnerRefusal(returned: unknown) {
    if (!(returned instanceof APIError) || !returned.body?.message) return

    const id = LAST_OWNER[returned.body.code ?? '']
    if (id) Object.assign(returned.body, { words: said(id, { detail: returned.body.message }).words })
}

const invalidId = (key: string) => {
    const { detail, words } = said('auth.invalid_id', {
        params: { key },
        detail: `\`${key}\` is not a valid id. Reload the page and try again.`
    })

    return new APIError('BAD_REQUEST', { code: 'INVALID_ID', message: detail, words })
}

/**
 * Ids are UUIDs: refuse anything else up front, so every dialect answers the same 400 instead of Postgres
 * failing on its uuid columns. Covers keys named `id` or `…Id` (also under `data`), and `memberIdOrEmail`
 * when it is not an email.
 */
function refuseNonUuidIds(input: unknown, depth = 0): void {
    if (depth > 8 || input === null || typeof input !== 'object' || Array.isArray(input)) {
        return
    }

    const record = input as Record<string, unknown>

    for (const [key, value] of Object.entries(record)) {
        const isId =
            key === 'id' ||
            /Id$/.test(key) ||
            (key === 'memberIdOrEmail' && typeof value === 'string' && !value.includes('@'))

        if (isId) {
            for (const item of [value].flat()) {
                if (typeof item === 'string' && !UUID.test(item)) {
                    throw invalidId(key)
                }
            }
        } else if (key === 'data') {
            // Organization routes nest the fields they change under `data`. Other objects (such as a passkey
            // response, whose `id` is a credential id) are not Grant ids.
            refuseNonUuidIds(value, depth + 1)
        }
    }
}

/**
 * Passkey sign-in is counted per address, which a whole office can share, so it allows more than the 3 per 10
 * seconds Better Auth applies to `/sign-in/*`. A passkey answer is a signature over a one-time challenge:
 * there is nothing to guess, and the limit only bounds load. Better Auth starts a count again after 10
 * seconds with no request allowed.
 */
const PASSKEY_SIGN_IN_LIMITS = {
    '/passkey/generate-authenticate-options': { window: 10, max: 20 },
    '/passkey/verify-authentication': { window: 10, max: 20 }
}

const NO_PROVIDER_TOKENS = { accessToken: null, refreshToken: null, idToken: null }

/** What changes something as whoever the cookie names: the organization routes and signing out. */
const ACTS_AS_THE_SESSION = /^\/(organization\/|sign-out$)/

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function parseBaseURL(value: string): URL {
    let url: URL

    try {
        url = new URL(value)
    } catch {
        throw new Error(
            `GRANT_BASE_URL must be an absolute URL such as https://grant.example.com, not "${value}".`
        )
    }

    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw new Error(
            `GRANT_BASE_URL must start with https:// (or http:// for local development), not "${value}".`
        )
    }

    return url
}

export const sessionCookieName = (baseURL: string) =>
    parseBaseURL(baseURL).protocol === 'https:' ? '__Host-grant_session' : 'grant_session'

/** The signed-in identity, in Grant's own terms rather than Better Auth's types. */
export interface AuthSession {
    user: { id: string; email: string; name: string; emailVerified: boolean; isInstanceAdmin: boolean }
    session: {
        id: string
        createdAt: Date
        expiresAt: Date
        activeOrganizationId: string | null
        /** When a passkey proved who this is: set on a passkey sign-in only (12 §6). */
        passkeyAt: Date | null
    }
}

/**
 * What the app uses. Keeping Better Auth behind this keeps it replaceable (01 §17 risk: library API changes).
 */
export interface Auth {
    /**
     * Serves `/api/auth/*`. `clientIp` is the address the server resolved from the socket and
     * GRANT_TRUST_PROXY (on Workers, `cf-connecting-ip`); rate limits are kept per address. `userAgent`,
     * when given, is the caller's already cut; otherwise the request's own is cut here.
     */
    handler(request: Request, clientIp: string | null, userAgent?: string | null): Promise<Response>
    /**
     * The session of an app request. Send `headers` back with the response: they carry the refreshed
     * session cookie, or the cookie's removal when the session ended.
     */
    getSession(headers: Headers): Promise<{ session: AuthSession | null; headers: Headers }>
    /**
     * Whose the session of `headers` is, for a connection that outlives its request: nothing is refreshed, so
     * asking again and again never keeps an idle session alive, and no cookie comes of it. Null once signed
     * out, expired or revoked.
     */
    peekSession(headers: Headers): Promise<{ userId: string; activeOrganizationId: string | null } | null>
    /**
     * The organizations the signed-in user is a member of, oldest first; null when the session ended since
     * it was read (signed out in another tab).
     */
    organizations(headers: Headers): Promise<Array<{ id: string; name: string; slug: string }> | null>
    /** How many passkeys the signed-in user has registered (0 with passkeys off); null when the session ended. */
    passkeyCount(headers: Headers): Promise<number | null>
    /**
     * Makes `organizationId` the session's active organization. The headers carry any cookie to send back;
     * null when the session ended.
     */
    setActiveOrganization(headers: Headers, organizationId: string): Promise<Headers | null>
    /** The user's role in the organization as Better Auth stores it (`owner`, or `admin,member`), or null. */
    memberRole(userId: string, organizationId: string): Promise<string | null>
    /** Everyone in the organization, the earliest first, with no check of who asks. */
    members(organizationId: string): Promise<OrgMember[]>
    invitations: Invitations
    /**
     * What the user lacks for step-up (12 §6): a confirmation with their passkey, a passkey to confirm with,
     * or a server that can take one (`unavailable` says why it cannot). `refused` when a request was turned
     * away for it, which is logged.
     */
    stepUpLacks(
        userId: string,
        refused: boolean
    ): Promise<'confirmation' | 'passkey' | { unavailable: string }>
}

/** When a passkey proved the session's person, in epoch milliseconds; NaN when none did. */
const provedAt = (session: AuthSession) => session.session.passkeyAt?.getTime() ?? Number.NaN

/** Exclusive epoch-millisecond deadline for an observed session, optionally requiring step-up; undefined
 * when it never met it. This bounds the observed session in time; it does not revalidate revocation or
 * membership.
 */
export function sessionValidUntil(session: AuthSession, requireStepUp: boolean): number | undefined {
    const created = session.session.createdAt.getTime()
    const expires = session.session.expiresAt.getTime()
    if (!Number.isFinite(created) || !Number.isFinite(expires)) return undefined
    // The age checks include their last millisecond; the stored expiration does not.
    const until = Math.min(expires, created + SESSION.absoluteSeconds * 1000 + 1)
    if (!requireStepUp) return until

    const proved = provedAt(session)
    return Number.isFinite(proved) ? Math.min(until, proved + SESSION.freshSeconds * 1000 + 1) : undefined
}

/** Exclusive deadline for Grant's default step-up window and session lifetime. */
export function freshUntil(session: AuthSession): number | undefined {
    return sessionValidUntil(session, true)
}

/**
 * Step-up (12 §6): an operation on a protected scope needs a passkey proof from within the fresh-auth window.
 * A sign-in with a provider, however recent, is none: a provider can sign a person in without asking.
 */
export function isFresh(
    session: AuthSession,
    now: Date,
    windowSeconds: number = SESSION.freshSeconds
): boolean {
    const at = now.getTime()
    const expires = session.session.expiresAt.getTime()
    // This check does not change how the freshness window handles replica clock skew. A session with no
    // proof compares as false.
    return (
        Number.isFinite(windowSeconds) &&
        windowSeconds >= 0 &&
        Number.isFinite(expires) &&
        at < expires &&
        at - provedAt(session) <= windowSeconds * 1000
    )
}

interface FoundSession {
    user: Omit<AuthSession['user'], 'isInstanceAdmin'> & { isInstanceAdmin?: boolean | null }
    session: AuthSession['session'] & { token: string }
}

export function createAuth(config: AuthConfig): Auth {
    const url = parseBaseURL(config.baseURL)
    const secure = url.protocol === 'https:'
    const cookieName = sessionCookieName(config.baseURL)

    // Better Auth skips this check in test environments; Grant checks it everywhere.
    if (config.secret.length < 32) {
        throw new Error('The auth secret must be at least 32 characters; derive it from GRANT_MASTER_KEY.')
    }

    const clock = config.clock ?? { now: () => new Date() }
    const ids = config.ids ?? uuidv7Generator(clock)
    const log = config.log ?? ((level, message) => console[level === 'error' ? 'error' : 'warn'](message))
    let warnedNoAddress = false
    const providers = new Set([
        ...(config.github ? ['github'] : []),
        ...(config.google ? ['google'] : []),
        ...(config.oidc ?? []).map(({ id }) => id)
    ])
    // Better Auth does not name the provider in every line its callback logs.
    const callbackProvider = new AsyncLocalStorage<string | undefined>()
    // Who sent the request that a member's removal or role change is part of, for the record of it.
    const asking = new AsyncLocalStorage<{ userId?: string; caller: AuthCaller }>()
    // Told of the member an invitation's accept adds, once the write is for good, and by whom.
    const accepting = new AsyncLocalStorage<{ added(): void; actor?: string } & AuthCaller>()
    /** Who made the request a member write belongs to: the request itself, or the accept it is part of. */
    const about = (): { actor: string | null } & AuthCaller => {
        const asked = asking.getStore()
        const accepted = accepting.getStore()

        return {
            actor: asked?.userId ?? accepted?.actor ?? null,
            ip: asked?.caller.ip ?? accepted?.ip ?? null,
            userAgent: asked?.caller.userAgent ?? accepted?.userAgent ?? null
        }
    }
    const passkeys = passkeySessions({ clock, log })
    const rules = passkeyRules({ clock, log, proofSeconds: SESSION.freshSeconds })
    const noPasskeys =
        config.passkey === false
            ? 'passkeys are turned off (GRANT_AUTH_PASSKEY=false)'
            : config.passkeyProblem
    const roles = roleStepUp({ clock, log, proofSeconds: SESSION.freshSeconds, unavailable: noPasskeys })

    const organizations = organization({
        // Teams are approver groups people make on purpose (D-10.13); no organization gets one by
        // itself, so the first one, which setup writes directly (D-12.24), matches every later one.
        teams: { enabled: true, defaultTeam: { enabled: false } },
        // Deleting an organization would leave its projects, releases and API tokens behind, tokens
        // still working and nobody left to revoke them. It comes with a flow that removes them (12 D-12.28).
        disableOrganizationDeletion: true,
        allowUserToCreateOrganization: async (user) =>
            config.canCreateOrganization
                ? config.canCreateOrganization({
                      id: user.id,
                      email: user.email,
                      isInstanceAdmin: (user as { isInstanceAdmin?: boolean }).isInstanceAdmin === true
                  })
                : false,
        membershipLimit: config.limits?.membersPerOrganization ?? ORGANIZATION_LIMITS.membersPerOrganization,
        invitationLimit: config.limits?.pendingInvitations ?? ORGANIZATION_LIMITS.pendingInvitations,
        invitationExpiresIn: INVITATION_SECONDS,
        organizationHooks: {
            // Judged again as it is taken: whoever sent it may have left, or be able to give less by now.
            async beforeAcceptInvitation({ invitation }) {
                const giver = await memberRole(invitation.inviterId, invitation.organizationId)

                if (!mayGive(giver, invitation.role)) {
                    throw new APIError('BAD_REQUEST', {
                        code: 'INVITATION_NOT_FOUND',
                        message: 'Invitation not found'
                    })
                }
            }
        },
        schema: {
            organization: { modelName: 'auth_organization' },
            member: { modelName: 'auth_member' },
            invitation: { modelName: 'auth_invitation' },
            team: { modelName: 'auth_team' },
            teamMember: { modelName: 'auth_team_member' }
        }
    })
    const { $ERROR_CODES: words } = organizations

    const auth = betterAuth({
        appName: 'Grant',
        baseURL: config.baseURL,
        basePath: '/api/auth',
        secret: config.secret,
        telemetry: { enabled: false },
        // Always set: Better Auth's own console logger would print what it is given as it is.
        logger: {
            level: 'warn',
            log: (level, message, ...details) => {
                const context = { providers, origin: url.origin, callback: callbackProvider.getStore() }

                log(level, ...safeLogLine(message, details, context))
            }
        },
        // An error that is no deliberate answer (APIError, redirect) rejects `handler`, for the app to
        // answer and log safely. Otherwise the router prints it to the console and answers an empty 500.
        onAPIError: { throw: true },
        // Members are written by the database, which keeps an owner and their project roles as it writes.
        database: keepingAnOwner(config.database, {
            refusals: {
                remove: words.YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER,
                setRole: words.YOU_CANNOT_LEAVE_THE_ORGANIZATION_WITHOUT_AN_OWNER
            },
            clock,
            ids,
            rolesTaken: ({ organizationId, userId, projects }) => {
                accepting.getStore()?.added()
                const who = about()

                for (const { projectId, roles } of projects) {
                    config.onRolesTaken?.({ organizationId, userId, projectId, roles, ...who })
                }
            },
            removed: ({ organizationId, userId, role }) => {
                const who = about()
                config.onMemberRemoved?.({ organizationId, userId, role, ...who })
            },
            roleChanged: ({ member, before }) => {
                const row = member as { organizationId: string; userId: string; role: string }
                config.onMemberRoleChanged?.({
                    organizationId: row.organizationId,
                    userId: row.userId,
                    before,
                    after: row.role,
                    ...about()
                })
            }
        }),
        // The library's lists of members answer any member with everyone's address, and its routes for
        // invitations take nothing but an id, or list them to any member. Closed over HTTP: Grant's own stand in.
        disabledPaths: [
            '/organization/get-full-organization',
            '/organization/list-members',
            ...CLOSED_INVITATION_PATHS
        ],
        emailAndPassword: { enabled: false },
        // On in every environment (Better Auth enables it only in production). The memory store is per
        // replica or isolate; Grant's shared limiter for /api/auth/* (13) replaces it in Phase 2.
        rateLimit:
            config.rateLimit === false
                ? { enabled: false }
                : {
                      enabled: true,
                      window: config.rateLimit?.windowSeconds ?? 60,
                      max: config.rateLimit?.max ?? 100,
                      customRules: PASSKEY_SIGN_IN_LIMITS
                  },
        user: {
            modelName: 'auth_user',
            // Set only when setup completes (12 §3.2, D-12.24): never from a request body.
            additionalFields: {
                isInstanceAdmin: { type: 'boolean', required: false, defaultValue: false, input: false }
            }
        },
        account: {
            modelName: 'auth_account',
            // Tokens are dropped by the hooks below; encryption covers any path that still stores one.
            encryptOAuthTokens: true,
            // Signing in with a new provider never attaches it to an existing user by email (12 §4.3).
            accountLinking: { enabled: true, disableImplicitLinking: true }
        },
        verification: { modelName: 'auth_verification' },
        session: {
            modelName: 'auth_session',
            expiresIn: SESSION.idleSeconds,
            updateAge: SESSION.refreshSeconds,
            freshAge: SESSION.freshSeconds,
            // Written when a session is made, and sent to nobody.
            additionalFields: {
                passkeyAt: { type: 'date', required: false, input: false, returned: false }
            }
        },
        socialProviders: {
            ...(config.github ? { github: { ...config.github, scope: ['read:user', 'user:email'] } } : {}),
            ...(config.google ? { google: config.google } : {})
        },
        advanced: {
            // Better Auth turns these off by itself when it thinks it runs in a test (NODE_ENV=test or a test
            // runner). A deployment must never depend on that guess, so they are always on.
            disableCSRFCheck: false,
            disableOriginCheck: false,
            // Read only the header `handler` sets, never X-Forwarded-For straight from a client (D-12.18).
            ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
            database: {
                generateId: () => ids.next(),
                // The library reads 100 rows unless told: its counts of owners and of pending invitations
                // must see all of them.
                defaultFindManyLimit: Math.max(
                    ORGANIZATION_LIMITS.membersPerOrganization,
                    config.limits?.membersPerOrganization ?? 0,
                    config.limits?.pendingInvitations ?? 0
                )
            },
            cookiePrefix: 'grant',
            // The name carries the prefix itself: Better Auth would otherwise add `__Secure-`, and
            // `__Host-` is stricter (Secure, Path=/, no Domain).
            useSecureCookies: false,
            cookies: { session_token: { name: cookieName } },
            defaultCookieAttributes: { httpOnly: true, secure, sameSite: 'lax', path: '/' }
        },
        hooks: {
            // Ids are UUIDs. Refuse anything else up front, so every dialect answers the same 400 instead of
            // Postgres failing on its uuid columns.
            before: createAuthMiddleware(async (ctx) => {
                // First, so that nothing is done for a page opened for someone else. Only for what came
                // over HTTP: Grant's own routes call these too, and judge the header themselves.
                if (
                    ctx.request?.method === 'POST' &&
                    ctx.headers?.has(VIEWER_HEADER) &&
                    ACTS_AS_THE_SESSION.test(ctx.path)
                ) {
                    const current = await signedIn(ctx, clock.now())
                    // With no session, the route answers that itself.
                    if (current) refuseAnotherViewer(ctx.headers, current.user.id)
                }

                if (/^\/(organization|passkey)\//.test(ctx.path)) {
                    refuseNonUuidIds(ctx.body)
                    refuseNonUuidIds(ctx.query)
                }
                await roles.before(ctx)
                const request = asking.getStore()
                if (request && /^\/organization\/(remove-member|leave|update-member-role)$/.test(ctx.path)) {
                    request.userId = (await signedIn(ctx, clock.now()))?.user.id
                }
                return rules.before(ctx)
            }),
            after: createAuthMiddleware(async (ctx) => {
                nameOwnerRefusal(ctx.context.returned)
                await passkeys.endReplaced(ctx)
                await rules.after(ctx)
            })
        },
        databaseHooks: {
            session: {
                create: {
                    before: async (session, ctx) => passkeys.start(session, ctx ?? undefined)
                }
            },
            // Grant signs people in and never calls a provider on their behalf (repositories go through
            // connections), so provider tokens are not kept at all: a database leak cannot expose them (13).
            account: {
                create: { before: async (account) => ({ data: { ...account, ...NO_PROVIDER_TOKENS } }) },
                update: { before: async (account) => ({ data: { ...account, ...NO_PROVIDER_TOKENS } }) }
            },
            user: {
                create: {
                    // Every account comes from an identity provider; one that does not vouch for the email
                    // cannot create a user (12 §4.3, AUTH_EMAIL_UNVERIFIED).
                    async before(user) {
                        if (!user.emailVerified) {
                            throw new APIError('FORBIDDEN', {
                                code: 'AUTH_EMAIL_UNVERIFIED',
                                message:
                                    'Your identity provider has not verified this email address. Verify it with the provider, then sign in again.'
                            })
                        }
                        return { data: { ...user, email: user.email.toLowerCase() } }
                    }
                }
            }
        },
        plugins: [
            organizations,
            genericOAuth({
                config: (config.oidc ?? []).map((provider) => ({
                    providerId: provider.id,
                    discoveryUrl: provider.discoveryUrl,
                    clientId: provider.clientId,
                    clientSecret: provider.clientSecret,
                    scopes: provider.scopes ?? ['openid', 'email', 'profile'],
                    pkce: true,
                    requireIdTokenVerification: true
                }))
            }),
            ...(config.passkey === false
                ? []
                : [
                      passkey({
                          rpID: url.hostname,
                          rpName: 'Grant',
                          origin: url.origin,
                          // Asked of the authenticator, and checked in the answer it signs.
                          authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
                          authentication: { afterVerification: passkeys.afterVerification },
                          schema: { passkey: { modelName: 'auth_passkey' } }
                      })
                  ])
        ]
    })

    async function memberRole(userId: string, organizationId: string): Promise<string | null> {
        // Ids are UUIDs; Postgres would fail on anything else rather than find nothing.
        if (!UUID.test(userId) || !UUID.test(organizationId)) {
            return null
        }

        const context = await auth.$context
        const member = await context.adapter.findOne<{ role: string }>({
            model: 'member',
            // Stored lowercase; Postgres would match any case, SQLite and D1 would not (12 D-12.28).
            where: [
                { field: 'organizationId', value: organizationId.toLowerCase() },
                { field: 'userId', value: userId.toLowerCase() }
            ]
        })

        return member?.role ?? null
    }

    const expiredCookie = () =>
        `${cookieName}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`

    /** Better Auth slides `expiresAt` forward on use; Grant also ends a session 30 days after sign-in. */
    const tooOld = (found: FoundSession) =>
        clock.now().getTime() - new Date(found.session.createdAt).getTime() > SESSION.absoluteSeconds * 1000

    async function end(found: FoundSession) {
        const context = await auth.$context
        await context.internalAdapter.deleteSession(found.session.token)
    }

    /** The call's result, or null when Better Auth finds the session gone (it ended since it was read). */
    async function whileSignedIn<T>(call: () => Promise<T>): Promise<T | null> {
        try {
            return await call()
        } catch (error) {
            if (error instanceof APIError && error.status === 'UNAUTHORIZED') {
                return null
            }

            throw error
        }
    }

    /** What an answer to `request` may do to the browser's session cookie. */
    async function keepCookie(request: Headers, response: Headers) {
        return passkeys.keepCookie(await auth.$context, request, response)
    }

    const toSession = ({ user, session }: FoundSession, proved: Date | null): AuthSession => ({
        user: {
            id: user.id,
            email: user.email,
            name: user.name,
            emailVerified: user.emailVerified,
            isInstanceAdmin: user.isInstanceAdmin === true
        },
        session: {
            id: session.id,
            createdAt: new Date(session.createdAt),
            expiresAt: new Date(session.expiresAt),
            activeOrganizationId: session.activeOrganizationId ?? null,
            passkeyAt: proved
        }
    })

    return {
        async handler(request, clientIp, userAgent) {
            const headers = new Headers(request.headers)
            headers.delete(CLIENT_IP_HEADER)
            // The route that called us knows the caller; a direct call (a Worker, a test) gives what the
            // request itself carries. Either way the agent is cut before anything keeps it.
            const agent = userAgent === undefined ? request.headers.get('user-agent') : userAgent
            const caller: AuthCaller = {
                ip: clientIp,
                userAgent: agent === null ? null : agent.slice(0, MAX_USER_AGENT)
            }

            if (clientIp) {
                headers.set(CLIENT_IP_HEADER, clientIp)
            } else if (!warnedNoAddress) {
                warnedNoAddress = true
                log(
                    'warn',
                    'auth.handler got no client address, so all clients share one rate-limit bucket. Pass the address from the socket and GRANT_TRUST_PROXY.'
                )
            }

            // The 30-day limit holds on Better Auth's own routes too: a session past it is deleted before the
            // request runs, so every route sees no session, and the browser is told to drop the cookie.
            let ended = false
            if (headers.has('cookie')) {
                let found: FoundSession | null
                try {
                    found = (await auth.api.getSession({
                        headers,
                        query: { disableRefresh: true }
                    })) as FoundSession | null
                } catch (error) {
                    if (!(error instanceof APIError && error.status === 'UNAUTHORIZED')) {
                        // Without this check a session past 30 days would get through; refuse rather than guess.
                        log('error', 'Could not check the session age, so the request was refused', error)
                        throw error
                    }
                    found = null
                }
                if (found && tooOld(found)) {
                    await end(found)
                    ended = true
                }
            }

            const { pathname } = new URL(request.url)
            const callback = /^\/api\/auth\/callback\/([^/]+)$/.exec(pathname)?.[1]
            let response = await callbackProvider.run(callback, () =>
                asking.run({ caller }, () => auth.handler(new Request(request, { headers })))
            )

            // A request that signs in again (OAuth callback, passkey) sets a new session cookie: keep it. A call
            // that rejects above sends no removal. The session is deleted all the same, so the browser's next
            // request finds none and is told to drop the cookie.
            if (
                ended &&
                !response.headers.getSetCookie().some((cookie) => cookie.startsWith(`${cookieName}=`))
            ) {
                response = new Response(response.body, response)
                response.headers.append('set-cookie', expiredCookie())
            }

            // Signing out removes the cookie whichever one the request set out with.
            if (pathname === '/api/auth/sign-out') return response

            const kept = await keepCookie(headers, response.headers)
            if (kept === response.headers) return response

            const { status, statusText } = response
            return new Response(response.body, { status, statusText, headers: kept })
        },

        async getSession(headers) {
            let result: { headers: Headers; response: FoundSession | null }

            try {
                result = (await auth.api.getSession({ headers, returnHeaders: true })) as typeof result
            } catch (error) {
                // The session was deleted while this request refreshed it (signed out in another tab).
                if (error instanceof APIError && error.status === 'UNAUTHORIZED') {
                    const removal = new Headers({ 'set-cookie': expiredCookie() })
                    return { session: null, headers: await keepCookie(headers, removal) }
                }
                throw error
            }

            const found = result.response

            if (!found) {
                return { session: null, headers: await keepCookie(headers, result.headers) }
            }

            if (tooOld(found)) {
                await end(found)
                const removal = new Headers({ 'set-cookie': expiredCookie() })
                return { session: null, headers: await keepCookie(headers, removal) }
            }

            return {
                session: toSession(found, await passkeyProofOf(await auth.$context, found.session.id)),
                headers: await keepCookie(headers, result.headers)
            }
        },

        async peekSession(headers) {
            const found = (await whileSignedIn(() =>
                auth.api.getSession({ headers, query: { disableRefresh: true, disableCookieCache: true } })
            )) as FoundSession | null

            return found && !tooOld(found)
                ? { userId: found.user.id, activeOrganizationId: found.session.activeOrganizationId ?? null }
                : null
        },

        async organizations(headers) {
            const list = (await whileSignedIn(() => auth.api.listOrganizations({ headers }))) as Array<{
                id: string
                name: string
                slug: string
                createdAt: Date | string
            }> | null

            if (!list) {
                return null
            }

            return list
                .map(({ id, name, slug, createdAt }) => ({ id, name, slug, createdAt: new Date(createdAt) }))
                .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
                .map(({ id, name, slug }) => ({ id, name, slug }))
        },

        async stepUpLacks(userId, refused) {
            if (refused) log('info', `A step-up was refused for account ${userId}`)
            if (noPasskeys) return { unavailable: noPasskeys }

            const context = await auth.$context
            const where = [{ field: 'userId', value: userId }]
            return (await context.adapter.findOne({ model: 'passkey', where })) ? 'confirmation' : 'passkey'
        },

        async passkeyCount(headers) {
            if (config.passkey === false) {
                return 0
            }

            const list = (await whileSignedIn(() => auth.api.listPasskeys({ headers }))) as unknown[] | null

            return list === null ? null : list.length
        },

        memberRole,

        members: async (organizationId) => orgMembers((await auth.$context).adapter, organizationId),

        invitations: invitations({
            context: () => auth.$context,
            create: (headers, body) => auth.api.createInvitation({ headers, body }),
            accept: (headers, invitationId, added, about) =>
                accepting.run(
                    {
                        added,
                        actor: about?.actor,
                        ip: about?.ip ?? null,
                        userAgent: about?.userAgent ?? null
                    },
                    () =>
                        auth.api.acceptInvitation({
                            headers,
                            body: { invitationId },
                            returnHeaders: true
                        })
                ),
            keepCookie,
            memberRole,
            log: (message, error) => log('error', message, error),
            clock,
            limit: config.limits?.pendingInvitations ?? ORGANIZATION_LIMITS.pendingInvitations
        }),

        async setActiveOrganization(headers, organizationId) {
            const result = (await whileSignedIn(() =>
                auth.api.setActiveOrganization({ headers, body: { organizationId }, returnHeaders: true })
            )) as { headers: Headers } | null

            // This answer may be slow enough for a passkey sign-in to have replaced the cookie meanwhile.
            return result ? keepCookie(headers, result.headers) : null
        }
    }
}
