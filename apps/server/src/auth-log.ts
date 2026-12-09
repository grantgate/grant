// SPDX-License-Identifier: Apache-2.0
// Better Auth's log lines, on Grant's logger so its redaction applies (13). pino serializes an Error only
// under `err`; elsewhere it logs as {}, which would hide why a sign-in or an OIDC discovery failed.

import type { AuthConfig } from '@grantgate/auth'

type Level = 'debug' | 'info' | 'warn' | 'error'

export type Logger = Record<Level, (fields: Record<string, unknown>, message: string) => void>

export function betterAuthLog(log: Logger): NonNullable<AuthConfig['log']> {
    return (level, message, ...details) => {
        const errors = details.filter((detail) => detail instanceof Error)
        const rest = details.filter((detail) => !(detail instanceof Error))

        log[level === 'success' ? 'info' : level](
            {
                ...(errors[0] !== undefined && { err: errors[0] }),
                ...(errors.length > 1 && { errors: errors.slice(1).map(String) }),
                ...(rest.length > 0 && { details: rest })
            },
            message
        )
    }
}
