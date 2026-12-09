// SPDX-License-Identifier: Apache-2.0
// Login providers from the environment (09 §16.2, 12 D-12.24): what Better Auth is given and what the
// dashboard shows on its sign-in buttons.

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
    auth: Pick<AuthConfig, 'github' | 'google' | 'oidc'>
}

export function loginFrom(config: Config): Login {
    const providers: LoginProvider[] = []
    const auth: Login['auth'] = {}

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
