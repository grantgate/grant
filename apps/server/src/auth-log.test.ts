// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { betterAuthLog, type Logger } from './auth-log.ts'

function logger() {
    const lines: Array<{ level: string; fields: Record<string, unknown>; message: string }> = []
    const at = (level: string) => (fields: Record<string, unknown>, message: string) =>
        lines.push({ level, fields, message })

    return {
        lines,
        log: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') } as Logger
    }
}

describe('betterAuthLog', () => {
    it('puts an error where pino serializes it, and keeps the other details', () => {
        const { lines, log } = logger()
        const discovery = new Error('OIDC discovery failed: 404')

        betterAuthLog(log)('error', 'sign-in failed', discovery, { provider: 'oidc' }, new Error('second'))
        betterAuthLog(log)('success', 'signed in')

        expect(lines).toEqual([
            {
                level: 'error',
                fields: { err: discovery, errors: ['Error: second'], details: [{ provider: 'oidc' }] },
                message: 'sign-in failed'
            },
            { level: 'info', fields: {}, message: 'signed in' }
        ])
    })
})
