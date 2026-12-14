// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { type AuthSession, isFresh, SESSION } from './better-auth.ts'

const started = Date.parse('2026-12-15T12:00:00Z')
const at = (deltaMs: number) => new Date(started + deltaMs)
const session = (expiresAt = at(SESSION.idleSeconds * 1000)): AuthSession => ({
    user: {
        id: 'user',
        email: 'user@example.test',
        name: 'User',
        emailVerified: true,
        isInstanceAdmin: false
    },
    session: { id: 'session', createdAt: at(0), expiresAt, activeOrganizationId: null }
})

describe('isFresh', () => {
    it('includes sign-in and the last instant of the fresh window', () => {
        const s = session()
        const limit = SESSION.freshSeconds * 1000
        expect(isFresh(s, at(0))).toBe(true)
        expect(isFresh(s, at(limit))).toBe(true)
        expect(isFresh(s, at(limit + 1))).toBe(false)
    })

    it('excludes the session expiration instant even inside the fresh window', () => {
        const s = session(at(60_000))
        expect(isFresh(s, at(59_999))).toBe(true)
        expect(isFresh(s, at(60_000))).toBe(false)
        expect(isFresh(s, at(60_001))).toBe(false)
    })

    it('rejects invalid time or window', () => {
        expect(isFresh(session(), at(NaN))).toBe(false)
        expect(isFresh(session(at(NaN)), at(0))).toBe(false)
        expect(isFresh(session(), at(0), Infinity)).toBe(false)
        expect(isFresh(session(), at(0), -1)).toBe(false)
    })
})
