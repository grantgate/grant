// SPDX-License-Identifier: Apache-2.0
// Sign-in errors Better Auth sends back as `?error=…`, in words the person can act on.

/** What a provider error code from Better Auth means for the person signing in (12 §4.3). */
export function signInErrorText(code: string): string {
    switch (code) {
        case 'AUTH_EMAIL_UNVERIFIED':
            return 'Your identity provider has not verified your email address. Verify it there, then sign in again.'
        case 'account_not_linked':
            return 'This email already belongs to an account that signs in another way. Sign in that way first, then link this provider from your profile.'
        default:
            return `Sign-in did not finish (${code}). Try again.`
    }
}
