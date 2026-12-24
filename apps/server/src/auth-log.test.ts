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
    it('writes the class names and the code of what was thrown, never its message', () => {
        const { lines, log } = logger()
        const driver = Object.assign(new TypeError('bound-secret'), { code: 'ECONNREFUSED' })
        const query = new Error('Failed query: bound-secret', { cause: driver })

        betterAuthLog(log)('error', 'Failed to parse state', query, new RangeError('bound-secret'))
        betterAuthLog(log)('success', 'signed in')

        expect(lines).toEqual([
            {
                level: 'error',
                fields: {
                    errorName: 'Error',
                    causeName: 'TypeError',
                    code: 'ECONNREFUSED',
                    errors: [{ errorName: 'RangeError' }]
                },
                message: 'Failed to parse state'
            },
            { level: 'info', fields: {}, message: 'signed in' }
        ])
    })
})
