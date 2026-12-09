// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { passkeyName } from './passkey.ts'
import { signInErrorText } from './sign-in-errors.ts'

describe('signInErrorText', () => {
    it('says what to do for the errors Grant raises, and names any other', () => {
        expect(signInErrorText('AUTH_EMAIL_UNVERIFIED')).toMatch(/Verify it there/)
        expect(signInErrorText('account_not_linked')).toMatch(/Sign in that way first/)
        expect(signInErrorText('state_mismatch')).toBe('Sign-in did not finish (state_mismatch). Try again.')
    })
})

describe('passkeyName', () => {
    it.each([
        [
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605 Version/17.0 Safari/605',
            'Safari on macOS'
        ],
        [
            'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537 Chrome/131.0 Safari/537 Edg/131.0',
            'Edge on Windows'
        ],
        ['Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0', 'Firefox on Linux'],
        ['curl/8.0', 'Browser']
    ])('%s', (agent, name) => {
        expect(passkeyName(agent)).toBe(name)
    })
})
