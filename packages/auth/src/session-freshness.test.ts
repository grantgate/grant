// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { type AuthSession, freshUntil, isFresh, SESSION, sessionValidUntil } from './better-auth.ts'

const started = Date.parse('2026-12-15T12:00:00Z')
const at = (deltaMs: number) => new Date(started + deltaMs)
/** A passkey sign-in unless `passkeyAt` says otherwise. */
const session = (
    expiresAt = at(SESSION.idleSeconds * 1000),
    passkeyAt: Date | null = at(0)
): AuthSession => ({
    user: {
        id: 'user',
        email: 'user@example.test',
        name: 'User',
        emailVerified: true,
        isInstanceAdmin: false
    },
    session: { id: 'session', createdAt: at(0), expiresAt, activeOrganizationId: null, passkeyAt }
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

    it('is never met without a passkey proof, however recent the sign-in', () => {
        const unproven = session(undefined, null)
        expect(isFresh(unproven, at(0))).toBe(false)
        expect(freshUntil(unproven)).toBeUndefined()
        expect(sessionValidUntil(unproven, true)).toBeUndefined()
        expect(sessionValidUntil(unproven, false)).toBe(started + SESSION.idleSeconds * 1000)
    })

    it('counts the window from the proof, and refuses one that is no time', () => {
        const limit = SESSION.freshSeconds * 1000
        const proved = session(undefined, at(60_000))
        expect(isFresh(proved, at(60_000 + limit))).toBe(true)
        expect(isFresh(proved, at(60_000 + limit + 1))).toBe(false)
        expect(freshUntil(proved)).toBe(started + 60_000 + limit + 1)
        expect(isFresh(session(undefined, at(NaN)), at(0))).toBe(false)
        expect(freshUntil(session(undefined, at(NaN)))).toBeUndefined()
    })

    it('rejects invalid time or window', () => {
        expect(isFresh(session(), at(NaN))).toBe(false)
        expect(isFresh(session(at(NaN)), at(0))).toBe(false)
        expect(isFresh(session(), at(0), Infinity)).toBe(false)
        expect(isFresh(session(), at(0), -1)).toBe(false)
    })
})

describe('freshUntil', () => {
    it('includes the last fresh millisecond but not the session expiry', () => {
        expect(freshUntil(session())).toBe(started + SESSION.freshSeconds * 1000 + 1)
        expect(freshUntil(session(at(60_000)))).toBe(started + 60_000)
    })

    it.each([0, SESSION.freshSeconds * 1000, SESSION.freshSeconds * 1000 + 1, 60_000])(
        'matches the existing check at offset %s for the default window',
        (offset) => {
            for (const observed of [session(), session(at(60_000))]) {
                expect(at(offset).getTime() < (freshUntil(observed) ?? -Infinity)).toBe(
                    isFresh(observed, at(offset))
                )
            }
        }
    )

    it('does not return a deadline for invalid session timestamps', () => {
        const invalid = session()
        invalid.session.createdAt = at(NaN)
        expect(freshUntil(invalid)).toBeUndefined()
        expect(freshUntil(session(at(NaN)))).toBeUndefined()
    })
})

describe('sessionValidUntil', () => {
    it('does not let idle refresh extend the absolute age limit', () => {
        const absoluteAge = SESSION.absoluteSeconds * 1000
        const observed = session(at(absoluteAge + SESSION.idleSeconds * 1000))
        expect(sessionValidUntil(observed, false)).toBe(started + absoluteAge + 1)
        expect(sessionValidUntil(observed, true)).toBe(started + SESSION.freshSeconds * 1000 + 1)
    })

    it('uses the stored expiry if it is sooner than either age limit', () => {
        const observed = session(at(60_000))
        expect(sessionValidUntil(observed, false)).toBe(started + 60_000)
        expect(sessionValidUntil(observed, true)).toBe(started + 60_000)
    })

    it('rejects invalid time evidence without step-up as well', () => {
        const invalid = session()
        invalid.session.createdAt = at(NaN)
        expect(sessionValidUntil(invalid, false)).toBeUndefined()
        expect(sessionValidUntil(session(at(NaN)), false)).toBeUndefined()
    })
})
