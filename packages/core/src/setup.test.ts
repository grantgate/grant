// SPDX-License-Identifier: Apache-2.0
// First-run setup (.plan/12 §3.1, D-12.24) against an in-memory repository.

import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import {
    type CompleteSetupWrite,
    MAX_SETUP_TOKENS,
    type SetupState,
    type SetupTokenRecord,
    type SetupTokens
} from './ports.ts'
import {
    checkSetupToken,
    completeSetup,
    missingSetupTokenError,
    SETUP_TOKEN_TTL_MS,
    type SetupError,
    startSetup
} from './setup.ts'

const PRESET = `grant_setup_${'p'.repeat(49)}`

function fakeTokens(): SetupTokens {
    let next = 0

    return {
        async issue() {
            const token = `grant_setup_${String(++next).padStart(49, '0')}`

            return { token, hash: `hash:${token}` }
        },
        isWellFormed: (token) => /^grant_setup_[0-9A-Za-z]{49}$/.test(token),
        hash: async (token) => `hash:${token}`,
        verify: async (token, hash) => /^grant_setup_[0-9A-Za-z]{49}$/.test(token) && `hash:${token}` === hash
    }
}

function setup() {
    let now = new Date('2026-12-09T10:00:00Z')
    let state: { completed: boolean; tokens: SetupTokenRecord[] } = { completed: false, tokens: [] }
    const writes: CompleteSetupWrite[] = []
    const slugs = new Set<string>()
    let id = 0
    const ports = {
        clock: { now: () => now },
        ids: { next: () => `0193d1f2-0000-7000-8000-${String(++id).padStart(12, '0')}` },
        tokens: fakeTokens(),
        setup: {
            async getSetupState(): Promise<SetupState> {
                return state.completed
                    ? { completed: true }
                    : {
                          completed: false,
                          tokens: state.tokens.filter((token) => token.expiresAt.getTime() > now.getTime())
                      }
            },
            async saveSetupToken(token: SetupTokenRecord) {
                if (state.completed) {
                    return false
                }

                state.tokens = [token, ...state.tokens].slice(0, MAX_SETUP_TOKENS)
                return true
            },
            async completeSetup(write: CompleteSetupWrite) {
                const token = state.tokens.find((stored) => stored.hash === write.tokenHash)

                if (state.completed || !token || token.expiresAt.getTime() <= write.now.getTime()) {
                    return 'invalid_token' as const
                }

                if (slugs.has(write.organization.slug)) {
                    return 'slug_taken' as const
                }

                state = { completed: true, tokens: [] }
                writes.push(write)
                return 'completed' as const
            }
        }
    }

    return {
        ports,
        writes,
        slugs,
        advance: (ms: number) => {
            now = new Date(now.getTime() + ms)
        },
        finish: (token: string, overrides: Partial<Parameters<typeof completeSetup>[1]> = {}) =>
            completeSetup(ports, {
                token,
                userId: 'user-1',
                passkeyMissing: false,
                organization: { name: 'Acme', slug: 'acme' },
                ...overrides
            })
    }
}

const pending = async (s: ReturnType<typeof setup>, preset?: string) => {
    const started = await startSetup(s.ports, preset)

    if (started.state !== 'pending') {
        throw new Error('expected a pending setup')
    }

    return started
}

/** What names a refusal, whose parameters tell nothing its English does not. */
function named(result: { ok: boolean; error?: SetupError }) {
    const { title, message: detail, hint, words } = result.error as SetupError
    expect(untold({ words, title, detail, hint })).toEqual([])

    return (words as { id: string } | undefined)?.id
}

describe('startSetup', () => {
    it('issues a token that lasts 24 hours and stores only its hash', async () => {
        const s = setup()
        const started = await pending(s)

        expect(started.expiresAt.getTime() - s.ports.clock.now().getTime()).toBe(SETUP_TOKEN_TTL_MS)
        expect(await s.ports.setup.getSetupState()).toEqual({
            completed: false,
            tokens: [
                {
                    hash: `hash:${started.token}`,
                    createdAt: s.ports.clock.now(),
                    expiresAt: started.expiresAt
                }
            ]
        })
    })

    it('keeps the token of every start, so each replica logs a link that works until it expires', async () => {
        const s = setup()
        const first = await pending(s)

        s.advance(1000)
        const second = await pending(s)

        expect(second.token).not.toBe(first.token)
        expect(await checkSetupToken(s.ports, first.token)).toMatchObject({
            ok: true,
            expiresAt: first.expiresAt
        })
        expect(await checkSetupToken(s.ports, second.token)).toMatchObject({
            ok: true,
            expiresAt: second.expiresAt
        })
        // The first expires a second before the second does.
        s.advance(SETUP_TOKEN_TTL_MS - 1000)
        expect(await checkSetupToken(s.ports, first.token)).toMatchObject({ ok: false })
        expect(await checkSetupToken(s.ports, second.token)).toMatchObject({ ok: true })
        expect(await s.finish(second.token)).toMatchObject({ ok: true })
    })

    it('uses a preset token, and refuses one that is not a setup token', async () => {
        const s = setup()

        expect(await pending(s, PRESET)).toMatchObject({ token: PRESET })
        await expect(startSetup(s.ports, 'grant_setup_short')).rejects.toThrow(
            /GRANT_SETUP_TOKEN is not a valid/
        )
    })

    it('issues nothing once setup has completed', async () => {
        const s = setup()

        await s.finish((await pending(s)).token)
        expect(await startSetup(s.ports)).toEqual({ state: 'completed' })
        expect(await startSetup(s.ports, PRESET)).toEqual({ state: 'completed' })
    })
})

describe('checkSetupToken', () => {
    it('refuses a wrong, mistyped or expired token with the same answer', async () => {
        const s = setup()
        const { token } = await pending(s)
        const invalid = { ok: false, error: { code: 'setup.invalid_token', status: 401 } }

        expect(await checkSetupToken(s.ports, PRESET)).toMatchObject(invalid)
        expect(await checkSetupToken(s.ports, token.slice(0, -1))).toMatchObject(invalid)
        s.advance(SETUP_TOKEN_TTL_MS - 1)
        expect(await checkSetupToken(s.ports, token)).toMatchObject({ ok: true })
        s.advance(1)
        expect(await checkSetupToken(s.ports, token)).toMatchObject(invalid)
    })

    it('refuses any token before one was issued', async () => {
        expect(await checkSetupToken(setup().ports, PRESET)).toMatchObject({
            ok: false,
            error: { code: 'setup.invalid_token' }
        })
    })
})

describe('completeSetup', () => {
    it('makes the signed-in user owner of the first organization, once', async () => {
        const s = setup()
        const { token } = await pending(s)
        const done = await s.finish(token, {
            organization: { name: '  Acme Platform ', slug: 'acme-platform' }
        })

        expect(done).toEqual({ ok: true, organizationId: s.writes[0]?.organization.id })
        expect(s.writes).toEqual([
            {
                tokenHash: `hash:${token}`,
                now: s.ports.clock.now(),
                userId: 'user-1',
                organization: { id: expect.any(String), name: 'Acme Platform', slug: 'acme-platform' },
                memberId: expect.any(String)
            }
        ])
        expect(await s.finish(token)).toMatchObject({
            ok: false,
            error: { code: 'setup.completed', status: 404 }
        })
        expect(await checkSetupToken(s.ports, token)).toMatchObject({
            ok: false,
            error: { code: 'setup.completed' }
        })
    })

    it.each([
        [{ name: '', slug: 'acme' }, ['name']],
        [{ name: 'a'.repeat(101), slug: 'acme' }, ['name']],
        [{ name: 'Acme\u0000', slug: 'acme' }, ['name']],
        [{ name: 'Acme\u202Eemca', slug: 'acme' }, ['name']],
        [{ name: 'Acme', slug: 'Acme' }, ['slug']],
        [{ name: 'Acme', slug: 'acme--x' }, ['slug']],
        [{ name: 'Acme', slug: '-acme' }, ['slug']],
        [{ name: 'Acme', slug: 'a'.repeat(49) }, ['slug']],
        [{ name: ' ', slug: '' }, ['name', 'slug']]
    ])('refuses the organization %o, naming %o', async (organization, fields) => {
        const s = setup()
        const result = await s.finish((await pending(s)).token, { organization })

        expect(result).toMatchObject({
            ok: false,
            error: {
                code: 'setup.invalid_organization',
                status: 422,
                details: { issues: fields.map((field) => ({ field })) }
            }
        })
        expect(named(result)).toBe(`setup.invalid_organization.${fields.length > 1 ? 'both' : fields[0]}`)
        expect(s.writes).toEqual([])
    })

    it('asks for a passkey first when passkeys are on and the user has none', async () => {
        const s = setup()
        const { token } = await pending(s)

        const refused = await s.finish(token, { passkeyMissing: true })
        expect(refused).toMatchObject({
            ok: false,
            error: { code: 'setup.passkey_required', status: 409 }
        })
        expect(named(refused)).toBe('setup.passkey_required')
        expect(await s.finish(token)).toMatchObject({ ok: true })
    })

    it('refuses an invalid token before anything else', async () => {
        const s = setup()

        await pending(s)
        expect(
            await s.finish(PRESET, { passkeyMissing: true, organization: { name: '', slug: '' } })
        ).toMatchObject({ ok: false, error: { code: 'setup.invalid_token' } })
    })

    it('says when the URL name is taken', async () => {
        const s = setup()

        s.slugs.add('acme')
        const refused = await s.finish((await pending(s)).token)
        expect(refused).toMatchObject({ ok: false, error: { code: 'setup.slug_taken', status: 409 } })
        expect(named(refused)).toBe('setup.slug_taken')
    })

    it('says the token expired when it ran out between the check and the write', async () => {
        const s = setup()
        const { token } = await pending(s)
        const write = s.ports.setup.completeSetup

        s.ports.setup.completeSetup = async (input) => {
            s.advance(SETUP_TOKEN_TTL_MS)
            return write({ ...input, now: s.ports.clock.now() })
        }
        const refused = await s.finish(token)
        expect(refused).toMatchObject({ ok: false, error: { code: 'setup.invalid_token' } })
        expect(named(refused)).toBe('setup.invalid_token.expired')
        expect(named({ ok: false, error: missingSetupTokenError })).toBe('setup.invalid_token.missing')
    })

    it('names that setup is done', async () => {
        const s = setup()
        const { token } = await pending(s)
        expect((await s.finish(token)).ok).toBe(true)

        expect(named(await checkSetupToken(s.ports, token))).toBe('setup.completed')
    })
})
