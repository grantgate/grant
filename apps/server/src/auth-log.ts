// SPDX-License-Identifier: Apache-2.0
// Sign-in's log lines, on Grant's logger. @grantgate/auth gives a fixed text and what was thrown; of that
// only class names and codes are written, as a message can quote a query's bound values (13).

import type { AuthConfig } from '@grantgate/auth'
import { errorFields } from './error-text.ts'

type Level = 'debug' | 'info' | 'warn' | 'error'

export type Logger = Record<Level, (fields: Record<string, unknown>, message: string) => void>

export function betterAuthLog(log: Logger): NonNullable<AuthConfig['log']> {
    return (level, message, ...thrown) => {
        const [first, ...rest] = thrown.map(errorFields)

        log[level === 'success' ? 'info' : level](
            { ...first, ...(rest.length > 0 && { errors: rest }) },
            message
        )
    }
}
