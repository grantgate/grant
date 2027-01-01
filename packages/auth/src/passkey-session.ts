// SPDX-License-Identifier: Apache-2.0
// A passkey sign-in is also how a person proves who they are for step-up (12 §6). The passkey plugin makes a
// new session for it, so a copy of the old cookie is not raised with it. These hooks mark that session with
// the time of the proof, keep the organization the person works in, and end the session it replaces. While
// somebody is signed in, a passkey of another account is refused.

import type { Clock } from '@grantgate/core'
import { said } from '@grantgate/words'
import type { AuthContext, GenericEndpointContext } from 'better-auth'
import { APIError } from 'better-auth/api'

export const SIGN_IN_PATH = '/passkey/verify-authentication'

/**
 * What replaces the proof of a session when a passkey is removed: long past, so it never counts, and unlike
 * no proof at all, so the session cannot add a passkey either.
 */
export const WITHDRAWN_PROOF = new Date(1000)

/** How long a request that set out with a replaced cookie is told apart from one of a session that ended. */
const REPLACED_MS = 5 * 60 * 1000

/** The session the request's cookie names, while it lasts. Reads only: nothing is refreshed or ended. */
export async function signedIn(ctx: GenericEndpointContext, now: Date) {
    const { name } = ctx.context.authCookies.sessionToken
    const token = await ctx.getSignedCookie(name, ctx.context.secret)
    const found = token ? await ctx.context.internalAdapter.findSession(token) : null

    return found && new Date(found.session.expiresAt) > now ? found : null
}

/** When a passkey proved the session's person. Better Auth leaves it out of what it answers, so: its row. */
export async function passkeyProofOf(context: { adapter: RowReader }, sessionId: string) {
    const row = await context.adapter.findOne<{ passkeyAt?: Date | string | null }>({
        model: 'session',
        where: [{ field: 'id', value: sessionId }]
    })

    return row?.passkeyAt ? new Date(row.passkeyAt) : null
}

interface RowReader {
    findOne<T>(query: { model: string; where: Array<{ field: string; value: string }> }): Promise<T | null>
}

/** A cookie's value as the request or `Set-Cookie` line writes it: compared, never read. */
function cookieValue(pairs: readonly string[], name: string) {
    for (const pair of pairs) {
        const at = pair.indexOf('=')
        if (at > 0 && pair.slice(0, at).trim() === name) return pair.slice(at + 1).trim()
    }

    return undefined
}

const sentCookie = (headers: Headers | undefined, name: string) =>
    cookieValue((headers?.get('cookie') ?? '').split(';'), name)

/** What a replaced cookie is remembered by: its hash, so that the database holds no session token. */
async function replacedName(value: string) {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))

    return `replaced-session:${[...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

export function passkeySessions(options: {
    clock: Clock
    log(level: 'error', message: string, ...details: unknown[]): void
}) {
    const { clock, log } = options

    return {
        /** The passkey plugin's `authentication.afterVerification`: no session has been made yet. */
        async afterVerification({
            ctx,
            clientData
        }: {
            ctx: GenericEndpointContext
            clientData: { id: string }
        }) {
            const current = await signedIn(ctx, clock.now())
            if (!current) return

            const used = await ctx.context.adapter.findOne<{ userId: string }>({
                model: 'passkey',
                where: [{ field: 'credentialID', value: clientData.id }]
            })

            if (used?.userId !== current.user.id) {
                const { detail, words } = said('auth.passkey_of_another_account', {
                    detail: 'This passkey belongs to another account. Use one of your own, or sign out first to sign in with it.'
                })
                throw new APIError('FORBIDDEN', {
                    code: 'AUTH_PASSKEY_OF_ANOTHER_ACCOUNT',
                    message: detail,
                    words
                })
            }
        },

        /**
         * What a session being made starts with, for `databaseHooks.session.create.before`: the proof, on a
         * passkey sign-in only, and the organization of the session it replaces, if still a member of it.
         * The proof is the session's own start, so a deadline counted from either is the same.
         */
        async start(
            { userId, createdAt }: { userId: string; createdAt?: Date },
            ctx: GenericEndpointContext | undefined
        ) {
            if (ctx?.path !== SIGN_IN_PATH) return undefined

            const organizationId = (await signedIn(ctx, clock.now()))?.session.activeOrganizationId as
                | string
                | undefined
            const member =
                organizationId &&
                (await ctx.context.adapter.findOne<{ id: string }>({
                    model: 'member',
                    where: [
                        { field: 'organizationId', value: organizationId },
                        { field: 'userId', value: userId }
                    ]
                }))

            return {
                data: {
                    passkeyAt: createdAt ?? clock.now(),
                    ...(member && { activeOrganizationId: organizationId })
                }
            }
        },

        /**
         * For Better Auth's `hooks.after`: the session a passkey sign-in replaced ends, once the new one is
         * stored and its cookie is on the answer. The sign-in stands though ending fails.
         */
        async endReplaced(ctx: GenericEndpointContext) {
            const made = ctx.path === SIGN_IN_PATH ? ctx.context.newSession : null
            if (!made) return

            try {
                const replaced = await signedIn(ctx, clock.now())
                const sent = sentCookie(ctx.headers, ctx.context.authCookies.sessionToken.name)
                if (!replaced || !sent || replaced.session.token === made.session.token) return

                // Before the session ends, so that no request finds it gone and unmarked.
                await ctx.context.internalAdapter.createVerificationValue({
                    identifier: await replacedName(sent),
                    value: 'replaced',
                    expiresAt: new Date(clock.now().getTime() + REPLACED_MS)
                })
                await ctx.context.internalAdapter.deleteSession(replaced.session.token)
            } catch (error) {
                log(
                    'error',
                    'A passkey sign-in could not end the session it replaced, which stays until it expires',
                    error
                )
            }
        },

        /**
         * The headers to answer `request` with. A request that set out with a cookie since replaced leaves the
         * cookie alone: the browser holds the new one by now, and an answer to the old one would remove it.
         */
        async keepCookie(
            context: Pick<AuthContext, 'authCookies' | 'internalAdapter'>,
            request: Headers,
            response: Headers
        ): Promise<Headers> {
            const { name } = context.authCookies.sessionToken
            const sent = sentCookie(request, name)
            if (!sent) return response

            // Removing the cookie, or setting the replaced one again.
            const stale = (line: string) => {
                const value = cookieValue([line.split(';')[0] as string], name)
                return value === '' || value === sent
            }
            const lines = response.getSetCookie()
            if (!lines.some(stale)) return response

            const marked = await context.internalAdapter.findVerificationValue(await replacedName(sent))
            if (!marked || new Date(marked.expiresAt) < clock.now()) return response

            const kept = new Headers(response)
            kept.delete('set-cookie')
            for (const line of lines.filter((each) => !stale(each))) kept.append('set-cookie', line)

            return kept
        }
    }
}
