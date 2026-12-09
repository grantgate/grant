// SPDX-License-Identifier: Apache-2.0
// Routes CI calls with a project token (`grant_ci_`, 12 §7): the token is checked before anything else, the
// body included, and must carry the permission the route needs. Personal tokens (`grant_pat_`) are not taken
// until project roles exist to bound them (Phase 2, 12 §7.3).

import type { Permission } from '@grantgate/config-model'
import { type ApiTokenPorts, type ApiTokenRecord, authenticateApiToken, tokenAllows } from '@grantgate/core'
import type { MiddlewareHandler } from 'hono'
import type { ClientIp } from './client-ip.ts'
import { problem } from './problem.ts'

const BEARER = /^Bearer +(\S+)$/i

export type ApiTokenVariables = { apiToken: ApiTokenRecord }

export function requireApiToken(
    ports: ApiTokenPorts,
    permission: Permission,
    clientIp: ClientIp = () => null
): MiddlewareHandler<{ Variables: ApiTokenVariables }> {
    return async (c, next) => {
        const presented = BEARER.exec(c.req.header('authorization') ?? '')?.[1]
        const result = presented ? await authenticateApiToken(ports, presented, clientIp(c)) : undefined

        if (!result?.ok || result.token.kind !== 'ci') {
            return problem(
                c,
                {
                    status: 401,
                    code: 'auth.unauthenticated',
                    title: 'API token required',
                    detail: presented
                        ? 'The API token is not valid: it is mistyped, revoked or expired.'
                        : 'Send a project CI token as "Authorization: Bearer grant_ci_…".',
                    hint: 'Create a token for the project in Grant, under Tokens.'
                },
                { 'www-authenticate': 'Bearer' }
            )
        }

        if (!tokenAllows(result.token, permission)) {
            return problem(c, {
                status: 403,
                code: 'auth.forbidden',
                title: `Needs ${permission}`,
                detail: `This token cannot ${permission}. Create a token that has it.`,
                permission
            })
        }

        c.set('apiToken', result.token)
        await next()
    }
}
