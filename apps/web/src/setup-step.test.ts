// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { ApiError } from './api.ts'
import { chooseLocale } from './i18n.ts'
import { CHECK_ONCE, needsFreshSignIn, passkeyBlocker, setupStep } from './setup-step.ts'

const done = <T>(data: T) => ({ isPending: false, isError: false, data })
const loading = { isPending: true, isError: false }
const failed = { isPending: false, isError: true }

const ready = {
    meta: done({ setupRequired: true, auth: { passkey: true } }),
    token: 'grant_setup_x',
    check: done({}),
    me: done({ user: {} }),
    passkeys: done([{}])
}

describe('setupStep', () => {
    it('walks from connecting to naming the organization', () => {
        expect(setupStep({ ...ready, meta: loading })).toBe('connecting')
        expect(setupStep({ ...ready, meta: failed })).toBe('server-error')
        expect(setupStep({ ...ready, meta: done({ setupRequired: false }) })).toBe('already-set-up')
        expect(setupStep({ ...ready, token: null })).toBe('no-token')
        expect(setupStep({ ...ready, check: failed })).toBe('token-error')
        expect(setupStep({ ...ready, check: loading })).toBe('checking')
        expect(setupStep({ ...ready, me: done(null) })).toBe('sign-in')
        expect(setupStep({ ...ready, me: failed })).toBe('server-error')
        expect(setupStep({ ...ready, passkeys: done([]) })).toBe('add-passkey')
        expect(setupStep(ready)).toBe('name-organization')
    })

    it('never offers the organization while the passkey count is unknown', () => {
        expect(setupStep({ ...ready, passkeys: loading })).toBe('passkeys-loading')
        expect(setupStep({ ...ready, passkeys: failed })).toBe('passkeys-error')
        expect(setupStep({ ...ready, passkeys: { isPending: false, isError: false } })).toBe(
            'passkeys-loading'
        )
    })

    it('skips the passkey step when passkeys are off', () => {
        const off = { ...ready, meta: done({ setupRequired: true, auth: { passkey: false } }) }

        expect(setupStep({ ...off, passkeys: { isPending: true, isError: false } })).toBe('name-organization')
    })
})

describe('needsFreshSignIn', () => {
    it('recognizes Better Auth refusing a passkey on an old sign-in', () => {
        expect(needsFreshSignIn(new ApiError(403, 'SESSION_NOT_FRESH', 'Session is not fresh'))).toBe(true)
        expect(needsFreshSignIn(new ApiError(403, 'FORBIDDEN', 'No'))).toBe(false)
        expect(needsFreshSignIn(new Error('The operation was cancelled'))).toBe(false)
        expect(needsFreshSignIn(null)).toBe(false)
    })
})

describe('CHECK_ONCE', () => {
    it('asks the rate-limited token check once per page load', () => {
        expect(CHECK_ONCE).toMatchObject({
            retry: false,
            staleTime: Number.POSITIVE_INFINITY,
            refetchOnWindowFocus: false,
            refetchOnMount: false,
            refetchOnReconnect: false
        })
    })
})

describe('passkeyBlocker', () => {
    it.each([
        [true, 'grant.example.com', null],
        [true, 'localhost', null],
        [false, 'grant.internal', /need https/],
        [true, '10.0.0.5', /need a host name/],
        [true, '[2001:db8::1]', /need a host name/]
    ])('secure %s at %s', (secure, hostname, blocked) => {
        const found = passkeyBlocker({ secure, hostname })

        if (blocked) {
            expect(found).toMatch(blocked)
            expect(found).not.toContain('GRANT_AUTH_PASSKEY')
        } else {
            expect(found).toBeNull()
        }
    })

    it('says it in Thai', async () => {
        await chooseLocale('th', false)

        try {
            expect(passkeyBlocker({ secure: false, hostname: 'grant.internal' })).toContain(
                'Passkey ต้องใช้ https'
            )
            expect(passkeyBlocker({ secure: true, hostname: '10.0.0.5' })).toContain('Passkey ต้องใช้ชื่อโฮสต์')
        } finally {
            await chooseLocale('en', false)
        }
    })
})
