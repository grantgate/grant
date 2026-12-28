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
