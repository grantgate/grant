// SPDX-License-Identifier: Apache-2.0
// API tokens (.plan/12 §7, D-12.27) against an in-memory repository.

import { describe, expect, it } from 'vitest'
import { API_TOKEN_TOUCH_MS, authenticateApiToken, issueCiToken, tokenAllows } from './api-tokens.ts'
import type { ApiTokenRecord, ApiTokens, NewApiToken } from './ports.ts'

const DAY = 24 * 60 * 60 * 1000

function setup() {
    let now = new Date('2026-12-09T10:00:00Z')
    let id = 0
    let issued = 0
    const rows: NewApiToken[] = []
    const touches: Array<{ id: string; at: Date; ip: string | null; since: Date }> = []
    const tokens: ApiTokens = {
        async issue(kind) {
            const token = `grant_${kind}_${String(++issued).padStart(49, '0')}`

            return { token, hash: `hash:${token}`, prefix: token.slice(0, 13), last4: token.slice(-4) }
        },
        kindOf: (token) =>
            /^grant_ci_\d{49}$/.test(token) ? 'ci' : /^grant_pat_\d{49}$/.test(token) ? 'pat' : null,
        hash: async (token) => `hash:${token}`
    }
    const ports = {
        clock: { now: () => now },
        ids: { next: () => `0193d1f2-0000-7000-8000-${String(++id).padStart(12, '0')}` },
        tokens,
        apiTokens: {
            async createApiToken(token: NewApiToken) {
                rows.push(token)
            },
            async findApiTokenByHash(hash: string) {
                const row = rows.find((candidate) => candidate.hash === hash)

                if (!row) {
                    return undefined
                }

                const { hash: _hash, ...record } = row as NewApiToken & Partial<ApiTokenRecord>

                return { lastUsedAt: null, lastUsedIp: null, revokedAt: null, ...record } as ApiTokenRecord
            },
            listApiTokens: async () => [],
            revokeApiToken: async () => undefined,
            async touchApiToken(tokenId: string, use: { at: Date; ip: string | null; since: Date }) {
                touches.push({ id: tokenId, ...use })
                Object.assign(rows.find((row) => row.id === tokenId) as object, { lastUsedAt: use.at })
            }
        }
    }

    return {
        ports,
        rows,
        touches,
        advance: (ms: number) => {
            now = new Date(now.getTime() + ms)
        },
        issue: (overrides: Partial<Parameters<typeof issueCiToken>[1]> = {}) =>
            issueCiToken(ports, {
                orgId: 'org-1',
                projectId: 'project-1',
                name: 'release pipeline',
                createdBy: 'user-1',
                ...overrides
            })
    }
}

describe('issueCiToken', () => {
    it('issues a release.create token for 90 days and stores only its hash', async () => {
        const s = setup()
        const issued = await s.issue({ name: '  release pipeline ' })

        expect(issued).toMatchObject({
            ok: true,
            token: `grant_ci_${'1'.padStart(49, '0')}`,
            record: {
                kind: 'ci',
                orgId: 'org-1',
                projectId: 'project-1',
                userId: null,
                name: 'release pipeline',
                scopes: ['release.create'],
                source: 'manual',
                expiresAt: new Date(s.ports.clock.now().getTime() + 90 * DAY),
                createdBy: 'user-1',
                revokedAt: null
            }
        })
        expect(s.rows).toHaveLength(1)
        expect(s.rows[0]).toMatchObject({
            hash: `hash:grant_ci_${'1'.padStart(49, '0')}`,
            prefix: 'grant_ci_0000'
        })
        expect(JSON.stringify(s.rows)).not.toContain(`"grant_ci_${'1'.padStart(49, '0')}"`)
    })

    it('takes a lifetime of up to 365 days, and a scope named twice once', async () => {
        const s = setup()

        expect(
            await s.issue({ scopes: ['release.create', 'release.create'], expiresInDays: 365 })
        ).toMatchObject({
            ok: true,
            record: {
                scopes: ['release.create'],
                expiresAt: new Date(s.ports.clock.now().getTime() + 365 * DAY)
            }
        })
    })

    it('gives no token action.run, which no route takes from one, and says what works', async () => {
        const s = setup()

        expect(await s.issue({ scopes: ['release.create', 'action.run'] })).toMatchObject({
            ok: false,
            error: {
                message: expect.stringMatching(
                    /starting a run takes a signed-in person\. Announce the release with the token .* press the button\./
                )
            }
        })
        expect(s.rows).toEqual([])
    })

    it.each([
        [{ name: ' ' }, ['name']],
        [{ name: 'a'.repeat(101) }, ['name']],
        [{ name: 'ci\u0007' }, ['name']],
        [{ name: 'ci\u0085' }, ['name']],
        [{ name: 'deploy\u202Eetadpu' }, ['name']],
        [{ name: 'ci\u200D' }, ['name']],
        [{ scopes: ['token.manage'] }, ['scopes']],
        [{ scopes: [] }, ['scopes']],
        [{ scopes: ['action.run'] }, ['scopes']],
        [{ expiresInDays: 0 }, ['expiresInDays']],
        [{ expiresInDays: 366 }, ['expiresInDays']],
        [{ expiresInDays: 1.5 }, ['expiresInDays']],
        [{ name: '', scopes: ['run.approve'], expiresInDays: 0 }, ['name', 'scopes', 'expiresInDays']]
    ])('refuses %o, naming %o', async (overrides, fields) => {
        const s = setup()

        expect(await s.issue(overrides)).toMatchObject({
            ok: false,
            error: {
                code: 'validation.failed',
                status: 422,
                details: { issues: fields.map((field) => ({ field })) }
            }
        })
        expect(s.rows).toEqual([])
    })
})

describe('authenticateApiToken', () => {
    async function issued() {
        const s = setup()
        const result = await s.issue()

        if (!result.ok) {
            throw new Error('expected a token')
        }

        return { ...s, token: result.token, record: result.record }
    }

    it('accepts a live token and records its use at most once a minute', async () => {
        const s = await issued()

        expect(
            await authenticateApiToken(s.ports, s.token, { ip: '198.51.100.7', kinds: ['ci'] })
        ).toMatchObject({
            ok: true,
            token: { id: s.record.id, scopes: ['release.create'] }
        })
        s.advance(API_TOKEN_TOUCH_MS - 1)
        await authenticateApiToken(s.ports, s.token, { ip: '198.51.100.8', kinds: ['ci'] })
        s.advance(1)
        await authenticateApiToken(s.ports, s.token, { ip: '198.51.100.9', kinds: ['ci'] })

        expect(s.touches.map((touch) => touch.ip)).toEqual(['198.51.100.7', '198.51.100.9'])
        expect(s.touches[1]?.since).toEqual(new Date(s.ports.clock.now().getTime() - API_TOKEN_TOUCH_MS))
    })

    it('refuses an unknown, mistyped, revoked or expired token with one answer', async () => {
        const s = await issued()
        const refused = { ok: false, error: { code: 'auth.unauthenticated', status: 401 } }

        expect(
            await authenticateApiToken(s.ports, `grant_ci_${'9'.repeat(49)}`, { ip: null, kinds: ['ci'] })
        ).toMatchObject(refused)
        expect(
            await authenticateApiToken(s.ports, 'grant_ci_typo', { ip: null, kinds: ['ci'] })
        ).toMatchObject(refused)

        Object.assign(s.rows[0] as object, { revokedAt: s.ports.clock.now() })
        expect(await authenticateApiToken(s.ports, s.token, { ip: null, kinds: ['ci'] })).toMatchObject(
            refused
        )

        Object.assign(s.rows[0] as object, { revokedAt: null })
        s.advance(90 * DAY)
        expect(await authenticateApiToken(s.ports, s.token, { ip: null, kinds: ['ci'] })).toMatchObject(
            refused
        )
        expect(s.touches).toEqual([])
    })

    it('turns away a kind of token the route does not take, before looking it up', async () => {
        const s = await issued()
        let lookups = 0
        const find = s.ports.apiTokens.findApiTokenByHash

        s.ports.apiTokens.findApiTokenByHash = async (hash) => {
            lookups += 1
            return find(hash)
        }

        expect(
            await authenticateApiToken(s.ports, `grant_pat_${'1'.repeat(49)}`, { ip: null, kinds: ['ci'] })
        ).toMatchObject({
            ok: false,
            error: { code: 'auth.unauthenticated', message: 'A personal token is not taken here.' }
        })
        expect(lookups).toBe(0)
        expect(s.touches).toEqual([])
        expect(await authenticateApiToken(s.ports, s.token, { ip: null, kinds: ['pat'] })).toMatchObject({
            ok: false,
            error: {
                message: 'A project CI token is not taken here.',
                hint: 'Send a grant_pat_ token instead.'
            }
        })
    })

    it('lets a valid token through when its use cannot be recorded, and says so', async () => {
        const s = await issued()
        const failures: unknown[] = []

        s.ports.apiTokens.touchApiToken = async () => {
            throw new Error('database is locked')
        }

        expect(
            await authenticateApiToken(
                { ...s.ports, onTouchFailed: (error) => failures.push(error) },
                s.token,
                { ip: null, kinds: ['ci'] }
            )
        ).toMatchObject({ ok: true })
        expect(failures).toEqual([new Error('database is locked')])
    })

    it('allows only what the token is scoped to', async () => {
        const { record } = await issued()

        expect(tokenAllows(record, 'release.create')).toBe(true)
        expect(tokenAllows(record, 'action.run')).toBe(false)
    })
})
