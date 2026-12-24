// SPDX-License-Identifier: Apache-2.0
// Failures that quote a secret, and a real log to see that none of it comes out.

import { pino } from 'pino'

export const SECRET = 'bound-secret@acme.test'

export class DrizzleQueryError extends Error {}

/** As a driver's failure arrives: the secret in the message, the cause and a property of its own. */
export function driverError(code = 'ECONNREFUSED') {
    const cause = Object.assign(new Error(`cause: ${SECRET}`), { code, detail: SECRET })

    return new DrizzleQueryError(`Failed query: select 1\nparams: ${SECRET}`, { cause })
}

/** errorFields of driverError(). */
export const DRIVER = { errorName: 'DrizzleQueryError', causeName: 'Error', code: 'ECONNREFUSED' }

/** A pino log as the server's: it would write a raw error whole, message and stack. */
export function capturedLog() {
    const lines: string[] = []
    const log = pino({ base: null, timestamp: false }, { write: (line: string) => lines.push(line) })

    return {
        log,
        text: () => lines.join(''),
        entries: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>)
    }
}
