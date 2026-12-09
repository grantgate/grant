// SPDX-License-Identifier: Apache-2.0
// Login providers from the environment (09 §16.2, 12 D-12.24): what Better Auth is given and what the
// dashboard shows on its sign-in buttons.

import { isIP } from 'node:net'
import type { AuthConfig } from '@grantgate/auth'
import type { Config } from './config.ts'

export interface LoginProvider {
    /** Better Auth's provider id: `github`, `google` or `oidc`. */
    id: 'github' | 'google' | 'oidc'
    /** On the sign-in button. Every provider signs in at /api/auth/sign-in/social. */
    name: string
}

export interface Login {
    providers: LoginProvider[]
    passkey: boolean
    /** For createAuth. */
    auth: Pick<AuthConfig, 'github' | 'google' | 'oidc' | 'passkey'>
}

export function loginFrom(config: Config): Login {
    const providers: LoginProvider[] = []
    const auth: Login['auth'] = { passkey: config.GRANT_AUTH_PASSKEY }

    if (config.GRANT_AUTH_GITHUB_CLIENT_ID && config.GRANT_AUTH_GITHUB_CLIENT_SECRET) {
        providers.push({ id: 'github', name: 'GitHub' })
        auth.github = {
            clientId: config.GRANT_AUTH_GITHUB_CLIENT_ID,
            clientSecret: config.GRANT_AUTH_GITHUB_CLIENT_SECRET
        }
    }

    if (config.GRANT_AUTH_GOOGLE_CLIENT_ID && config.GRANT_AUTH_GOOGLE_CLIENT_SECRET) {
        providers.push({ id: 'google', name: 'Google' })
        auth.google = {
            clientId: config.GRANT_AUTH_GOOGLE_CLIENT_ID,
            clientSecret: config.GRANT_AUTH_GOOGLE_CLIENT_SECRET
        }
    }

    if (
        config.GRANT_AUTH_OIDC_ISSUER &&
        config.GRANT_AUTH_OIDC_CLIENT_ID &&
        config.GRANT_AUTH_OIDC_CLIENT_SECRET
    ) {
        providers.push({ id: 'oidc', name: config.GRANT_AUTH_OIDC_NAME ?? 'Single sign-on' })
        auth.oidc = [
            {
                id: 'oidc',
                discoveryUrl: `${config.GRANT_AUTH_OIDC_ISSUER.replace(/\/+$/, '')}/.well-known/openid-configuration`,
                clientId: config.GRANT_AUTH_OIDC_CLIENT_ID,
                clientSecret: config.GRANT_AUTH_OIDC_CLIENT_SECRET
            }
        ]
    }

    return { providers, passkey: config.GRANT_AUTH_PASSKEY, auth }
}

/**
 * Why passkeys cannot work at GRANT_BASE_URL, if they cannot: browsers allow them only in a secure context
 * (https, or http on localhost) and on a host name, never an IP address (WebAuthn RP ID).
 */
export function passkeyProblem(baseUrl: string): string | undefined {
    const { protocol, hostname } = new URL(baseUrl)
    const host = hostname.replace(/^\[|\]$/g, '')
    const local = host === 'localhost' || host.endsWith('.localhost')

    if (isIP(host)) {
        return `passkeys cannot work at ${baseUrl}: browsers need a host name, not an IP address. Give Grant a host name in GRANT_BASE_URL, or set GRANT_AUTH_PASSKEY=false`
    }

    if (protocol !== 'https:' && !local) {
        return `passkeys cannot work at ${baseUrl}: browsers allow them only over https (or on localhost). Serve Grant over https, or set GRANT_AUTH_PASSKEY=false`
    }

    return undefined
}
