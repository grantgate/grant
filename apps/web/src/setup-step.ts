// SPDX-License-Identifier: Apache-2.0
// Which step the setup page shows (12 D-12.24), from what its queries know so far. A step is shown only once
// the facts it rests on are known: a passkey count still loading, or one that failed to load, is not "has a
// passkey".

import type { ApiError } from './api.ts'

interface Known<T> {
    isPending: boolean
    isError: boolean
    data?: T
}

export type SetupStep =
    | 'connecting'
    | 'server-error'
    | 'already-set-up'
    | 'no-token'
    | 'token-error'
    | 'checking'
    | 'sign-in'
    | 'passkeys-loading'
    | 'passkeys-error'
    | 'add-passkey'
    | 'name-organization'

export function setupStep({
    meta,
    token,
    check,
    me,
    passkeys
}: {
    meta: Known<{ setupRequired?: boolean; auth?: { passkey: boolean } }>
    token: string | null
    check: Known<unknown>
    me: Known<unknown | null>
    passkeys: Known<unknown[]>
}): SetupStep {
    if (meta.isPending) {
        return 'connecting'
    }

    if (meta.isError || !meta.data) {
        return 'server-error'
    }

    if (!meta.data.setupRequired) {
        return 'already-set-up'
    }

    if (!token) {
        return 'no-token'
    }

    if (check.isError) {
        return 'token-error'
    }

    if (check.isPending || me.isPending) {
        return 'checking'
    }

    if (me.isError) {
        return 'server-error'
    }

    if (!me.data) {
        return 'sign-in'
    }

    if (meta.data.auth?.passkey) {
        if (passkeys.isError) {
            return 'passkeys-error'
        }

        if (passkeys.isPending || !passkeys.data) {
            return 'passkeys-loading'
        }

        if (passkeys.data.length === 0) {
            return 'add-passkey'
        }
    }

    return 'name-organization'
}

/** Better Auth adds a passkey only within 5 minutes of signing in (12 §5.2): sign in again, then add it. */
export const needsFreshSignIn = (error: unknown) =>
    (error as Partial<ApiError> | null)?.code === 'SESSION_NOT_FRESH'

/** The token check runs once per page load: the server allows few setup requests a minute (09 §17). */
export const CHECK_ONCE = {
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchOnMount: false,
    refetchOnReconnect: false
} as const

/**
 * Why this page cannot add a passkey, if it cannot: browsers allow passkeys only in a secure context (https,
 * or http on localhost) and on a host name, never an IP address.
 */
export function passkeyBlocker({ secure, hostname }: { secure: boolean; hostname: string }): string | null {
    const host = hostname.replace(/^\[|\]$/g, '')
    const ip = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')

    if (ip) {
        return `Passkeys need a host name, and Grant is open at the address ${host}. Open Grant at its host name, or have the server admin set GRANT_AUTH_PASSKEY=false and restart it.`
    }

    if (!secure) {
        return 'Passkeys need https (or localhost). Open Grant over https, or have the server admin set GRANT_AUTH_PASSKEY=false and restart it.'
    }

    return null
}
