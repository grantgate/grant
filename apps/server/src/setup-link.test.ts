// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { announceSetup } from './setup-link.ts'

const TOKEN = `grant_setup_${'a'.repeat(49)}`
const pending = { state: 'pending' as const, token: TOKEN, expiresAt: new Date('2026-12-10T10:00:00Z') }

function output() {
    const logged: Array<{ fields: Record<string, unknown>; message: string }> = []
    const written: string[] = []

    return {
        logged,
        written,
        out: {
            warn: (fields: Record<string, unknown>, message: string) => logged.push({ fields, message }),
            write: (text: string) => written.push(text)
        }
    }
}

describe('announceSetup', () => {
    it('writes a generated link once to standard output and keeps the token out of the log', () => {
        const { logged, written, out } = output()

        announceSetup(pending, { baseUrl: 'https://grant.example.com', preset: false }, out)

        expect(written.join('')).toContain(`https://grant.example.com/setup#token=${TOKEN}`)
        expect(logged).toEqual([
            {
                fields: { expiresAt: '2026-12-10T10:00:00.000Z' },
                message: expect.stringContaining('standard output')
            }
        ])
        expect(JSON.stringify(logged)).not.toContain(TOKEN)
    })

    it('never prints a preset token, only where to use it', () => {
        const { logged, written, out } = output()

        announceSetup(pending, { baseUrl: 'https://grant.example.com', preset: true }, out)

        expect(written).toEqual([])
        expect(logged[0]?.message).toContain(
            'https://grant.example.com/setup#token= followed by the GRANT_SETUP_TOKEN'
        )
        expect(JSON.stringify(logged)).not.toContain(TOKEN)
    })

    it('says nothing once setup has completed', () => {
        const { logged, written, out } = output()

        announceSetup({ state: 'completed' }, { baseUrl: 'https://grant.example.com', preset: false }, out)
        expect([...logged, ...written]).toEqual([])
    })
})
