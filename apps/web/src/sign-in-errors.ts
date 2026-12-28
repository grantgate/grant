// SPDX-License-Identifier: Apache-2.0
// Sign-in errors Better Auth sends back as `?error=…`, in words the person can act on.

import { i18n } from './i18n.ts'

/** What a provider error code from Better Auth means for the person signing in (12 §4.3). */
export function signInErrorText(code: string): string {
    switch (code) {
        case 'AUTH_EMAIL_UNVERIFIED':
            return i18n.t('errors:signIn.emailUnverified')
        case 'account_not_linked':
            return i18n.t('errors:signIn.accountNotLinked')
        default:
            return i18n.t('errors:signIn.notFinished', { code })
    }
}

/** Reads a provider's `?error=` once and takes it out of the address bar. */
export function takeSignInError(): Error | null {
    const code = new URLSearchParams(window.location.search).get('error')

    if (!code) return null
    const url = new URL(window.location.href)

    url.searchParams.delete('error')
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
    return new Error(signInErrorText(code))
}
