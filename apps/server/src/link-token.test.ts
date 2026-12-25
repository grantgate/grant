// SPDX-License-Identifier: Apache-2.0
import { createHmac } from 'node:crypto'
import { uuidv7Generator } from '@grantgate/core'
import { describe, expect, it } from 'vitest'
import { deriveSubkey } from './keys.ts'
import { createLinkTokens, LINK_TTL_MS } from './link-token.ts'

const key = (byte: number) => Buffer.alloc(32, byte).toString('base64')
let now = new Date('2026-12-10T10:00:00Z')
const clock = { now: () => now }
const ids = uuidv7Generator(clock)
const subject = {
    orgId: ids.next(),
    projectId: ids.next(),
    releaseId: ids.next(),
    releaseRevision: 3,
    actionId: 'deploy',
    environmentId: 'production'
}
const tokens = (...keys: number[]) => createLinkTokens({ masterKeys: keys.map(key), clock, ids })
const decoded = (token: string) =>
    JSON.parse(Buffer.from(token.split('.')[0] as string, 'base64url').toString('utf8'))
/** A token of any payload under any subkey, as only someone holding that key could make it. */
const forged = (payload: string, subkey = deriveSubkey([key(1)], 'link')) => {
    const body = Buffer.from(payload).toString('base64url')
    const mac = createHmac('sha256', Buffer.from(subkey, 'base64url')).update(body).digest('base64url')

    return `${body}.${mac}`
}

describe('link tokens', () => {
    it('carries what was pressed as ids, a link id and an expiry, and nothing else', () => {
        now = new Date('2026-12-10T10:00:00Z')
        const { token, link } = tokens(1).sign(subject)

        expect(link).toEqual({
            ...subject,
            id: expect.any(String),
            expiresAt: new Date('2026-12-11T10:00:00Z')
        })
        expect(decoded(token)).toEqual({
            v: 1,
            org: subject.orgId,
            project: subject.projectId,
            release: subject.releaseId,
            revision: 3,
            action: 'deploy',
            environment: 'production',
            id: link.id,
            exp: Date.parse('2026-12-11T10:00:00Z') / 1000
        })
        expect(tokens(1).verify(token)).toEqual({ ok: true, link })
        expect(tokens(1).sign(subject).link.id).not.toBe(link.id)
    })

    it('reads an action with no environment', () => {
        const { token } = tokens(1).sign({ ...subject, environmentId: null })

        expect(tokens(1).verify(token)).toMatchObject({ ok: true, link: { environmentId: null } })
    })

    it('refuses anything that is not byte for byte what it signed', () => {
        const { token } = tokens(1).sign(subject)
        const [body, mac] = token.split('.') as [string, string]
        const other = tokens(1)
            .sign({ ...subject, actionId: 'rollback' })
            .token.split('.') as [string, string]
        // The last character of a base64url MAC has bits that decoding drops: a different spelling still fails.
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
        const respelled = alphabet[alphabet.indexOf(mac.at(-1) as string) ^ 1] as string

        for (const altered of [
            '',
            body,
            `${body}.`,
            `.${mac}`,
            `${token}.x`,
            `${token}=`,
            `${body}.${other[1]}`,
            `${other[0]}.${mac}`,
            `${body}.${mac.slice(0, -1)}${respelled}`,
            `${body.slice(0, -1)}.${mac}`,
            `${'a'.repeat(3000)}.${mac}`
        ]) {
            expect(tokens(1).verify(altered), altered.slice(0, 40)).toEqual({ ok: false, reason: 'invalid' })
        }
    })

    it('refuses a token of another subkey, and a signed payload that is not a link', () => {
        const { token } = tokens(1).sign(subject)
        const payload = Buffer.from(token.split('.')[0] as string, 'base64url').toString('utf8')

        expect(tokens(1).verify(forged(payload)).ok).toBe(true)
        expect(tokens(1).verify(forged(payload, deriveSubkey([key(1)], 'auth')))).toEqual({
            ok: false,
            reason: 'invalid'
        })
        for (const wrong of ['not json', '{}', JSON.stringify({ ...decoded(token), note: 'typed' })]) {
            expect(tokens(1).verify(forged(wrong))).toEqual({ ok: false, reason: 'invalid' })
        }
    })

    it('ends after its time, still saying whose it was', () => {
        now = new Date('2026-12-10T10:00:00Z')
        const { token, link } = tokens(1).sign(subject)

        now = new Date(now.getTime() + LINK_TTL_MS - 1)
        expect(tokens(1).verify(token).ok).toBe(true)
        now = new Date(now.getTime() + 1)
        expect(tokens(1).verify(token)).toEqual({ ok: false, reason: 'expired', link })
        now = new Date('2026-12-10T10:00:00Z')
    })

    it('keeps a link working over a key rotation while the old key is still configured', () => {
        const before = tokens(1).sign(subject).token
        const after = tokens(2, 1).sign(subject).token

        expect(tokens(2, 1).verify(before).ok).toBe(true)
        // New links are signed with the active key alone.
        expect(tokens(2).verify(after).ok).toBe(true)
        expect(tokens(2).verify(before)).toEqual({ ok: false, reason: 'invalid' })
    })
})
