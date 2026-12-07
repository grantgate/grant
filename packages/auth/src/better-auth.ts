// SPDX-License-Identifier: Apache-2.0
// Better Auth wired the way .plan/12 asks: no passwords (D-12.1), login with GitHub, Google or any OIDC
// provider (ID tokens verified against the provider's JWKS, PKCE always), passkeys, organizations with
// teams (D-10, D-10.13), `auth_` tables with UUIDv7 ids (D-10.1), no implicit account linking by email
// (§4.3), and the session cookie of §5.1. It runs on Node and on Workers (with `nodejs_compat`).

import { passkey } from '@better-auth/passkey'
import type { Clock, IdGenerator } from '@grantgate/core'
import { uuidv7Generator } from '@grantgate/core'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { APIError } from 'better-auth/api'
import { genericOAuth, organization } from 'better-auth/plugins'

/** The database side, as `@grantgate/db` exposes it on `Store.authDatabase`. */
export interface AuthDatabase {
    db: unknown
    provider: 'sqlite' | 'pg'
    schema: Record<string, unknown>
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
    /** Signs cookies and state; derive it from GRANT_MASTER_KEY, never reuse the key itself. */
    secret: string
    github?: { clientId: string; clientSecret: string }
    google?: { clientId: string; clientSecret: string }
    oidc?: OidcProvider[]
    /** Who may create organizations (instance setting, 12 §3.2). */
    canCreateOrganization?: (user: { id: string; email: string }) => boolean | Promise<boolean>
    /**
     * Requests per client per window on /api/auth/* (default 100 per 60 seconds; sign-in stays at Better
     * Auth's 3 per 10 seconds). `false` turns it off, for tests only.
     */
    rateLimit?: false | { windowSeconds: number; max: number }
    ids?: IdGenerator
    clock?: Clock
    /** Better Auth's log lines, routed to Grant's logger so redaction applies (13). Defaults to the console. */
    log?: (
        level: 'debug' | 'info' | 'success' | 'warn' | 'error',
        message: string,
        ...details: unknown[]
    ) => void
}

const DAY = 24 * 60 * 60

/** Session lifetimes from 12 §5.2. The absolute 30-day limit is enforced by Grant on `createdAt`. */
export const SESSION = {
    idleSeconds: 7 * DAY,
    refreshSeconds: DAY,
    freshSeconds: 5 * 60,
    absoluteSeconds: 30 * DAY
} as const

/** Set by Grant's server from the socket address and its trusted proxies; clients cannot send it. */
export const CLIENT_IP_HEADER = 'x-grant-client-ip'

export const sessionCookieName = (baseURL: string) =>
    new URL(baseURL).protocol === 'https:' ? '__Host-grant_session' : 'grant_session'

/** The signed-in identity, in Grant's own terms rather than Better Auth's types. */
export interface AuthSession {
    user: { id: string; email: string; name: string; emailVerified: boolean }
    session: { id: string; createdAt: Date; expiresAt: Date; activeOrganizationId: string | null }
}

/**
 * What the app uses: the HTTP handler mounted at `/api/auth/*`, and session lookup for every other
 * request. Keeping Better Auth behind this keeps it replaceable (01 §17 risk: library API changes).
 */
export interface Auth {
    handler(request: Request): Promise<Response>
    getSession(headers: Headers): Promise<AuthSession | null>
}

/**
 * Step-up (12 §6): an operation on a protected scope needs a session started within the fresh-auth window.
 * Signing in again with a passkey or the identity provider creates a new session, which is fresh.
 */
export const isFresh = (session: AuthSession, now: Date, windowSeconds: number = SESSION.freshSeconds) =>
    now.getTime() - session.session.createdAt.getTime() <= windowSeconds * 1000

export function createAuth(config: AuthConfig): Auth {
    const url = new URL(config.baseURL)
    const secure = url.protocol === 'https:'

    // Better Auth skips this check in test environments; Grant checks it everywhere.
    if (config.secret.length < 32) {
        throw new Error('The auth secret must be at least 32 characters; derive it from GRANT_MASTER_KEY.')
    }
    const clock = config.clock ?? { now: () => new Date() }
    const ids = config.ids ?? uuidv7Generator(clock)

    const auth = betterAuth({
        appName: 'Grant',
        baseURL: config.baseURL,
        basePath: '/api/auth',
        secret: config.secret,
        telemetry: { enabled: false },
        ...(config.log ? { logger: { level: 'warn' as const, log: config.log } } : {}),
        database: drizzleAdapter(config.database.db as never, {
            provider: config.database.provider,
            schema: config.database.schema
        }),
        emailAndPassword: { enabled: false },
        // On in every environment (Better Auth enables it only in production). The memory store is per
        // replica or isolate; Grant's shared limiter for /api/auth/* (13) replaces it in Phase 2.
        rateLimit:
            config.rateLimit === false
                ? { enabled: false }
                : {
                      enabled: true,
                      window: config.rateLimit?.windowSeconds ?? 60,
                      max: config.rateLimit?.max ?? 100
                  },
        user: { modelName: 'auth_user' },
        account: {
            modelName: 'auth_account',
            // Signing in with a new provider never attaches it to an existing user by email (12 §4.3).
            accountLinking: { enabled: true, disableImplicitLinking: true }
        },
        verification: { modelName: 'auth_verification' },
        session: {
            modelName: 'auth_session',
            expiresIn: SESSION.idleSeconds,
            updateAge: SESSION.refreshSeconds,
            freshAge: SESSION.freshSeconds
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
            // Never X-Forwarded-For straight from the client: the server resolves the address from the socket
            // and GRANT_TRUST_PROXY, strips any incoming copy of this header, then sets it (13).
            ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
            database: { generateId: () => ids.next() },
            cookiePrefix: 'grant',
            // The name carries the prefix itself: Better Auth would otherwise add `__Secure-`, and
            // `__Host-` is stricter (Secure, Path=/, no Domain).
            useSecureCookies: false,
            cookies: { session_token: { name: sessionCookieName(config.baseURL) } },
            defaultCookieAttributes: { httpOnly: true, secure, sameSite: 'lax', path: '/' }
        },
        databaseHooks: {
            user: {
                create: {
                    // Every account comes from an identity provider; one that does not vouch for the email
                    // cannot create a user (12 §4.3, AUTH_EMAIL_UNVERIFIED).
                    async before(user) {
                        if (!user.emailVerified) {
                            throw new APIError('FORBIDDEN', {
                                code: 'AUTH_EMAIL_UNVERIFIED',
                                message: 'Your identity provider has not verified this email address.'
                            })
                        }
                        return { data: { ...user, email: user.email.toLowerCase() } }
                    }
                }
            }
        },
        plugins: [
            organization({
                teams: { enabled: true },
                allowUserToCreateOrganization: async (user) =>
                    config.canCreateOrganization ? config.canCreateOrganization(user) : false,
                schema: {
                    organization: { modelName: 'auth_organization' },
                    member: { modelName: 'auth_member' },
                    invitation: { modelName: 'auth_invitation' },
                    team: { modelName: 'auth_team' },
                    teamMember: { modelName: 'auth_team_member' }
                }
            }),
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
            passkey({
                rpID: url.hostname,
                rpName: 'Grant',
                origin: url.origin,
                authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
                schema: { passkey: { modelName: 'auth_passkey' } }
            })
        ]
    })

    return {
        handler: (request) => auth.handler(request),
        async getSession(headers) {
            const found = await auth.api.getSession({ headers })

            if (!found) {
                return null
            }

            // Better Auth slides `expiresAt` forward on use; Grant also ends a session 30 days after sign-in.
            if (
                clock.now().getTime() - new Date(found.session.createdAt).getTime() >
                SESSION.absoluteSeconds * 1000
            ) {
                return null
            }

            const { user, session } = found as {
                user: AuthSession['user']
                session: Omit<AuthSession['session'], 'activeOrganizationId'> & {
                    activeOrganizationId?: string | null
                }
            }

            return {
                user: { id: user.id, email: user.email, name: user.name, emailVerified: user.emailVerified },
                session: {
                    id: session.id,
                    createdAt: new Date(session.createdAt),
                    expiresAt: new Date(session.expiresAt),
                    activeOrganizationId: session.activeOrganizationId ?? null
                }
            }
        }
    }
}
