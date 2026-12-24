// SPDX-License-Identifier: Apache-2.0
// Testing an HTTP connection (.plan/11 §5.2): that its base URL is one Grant may reach and that something
// answers there. Only headers are asked for, without credentials: those belong to each action.

import {
    type ConnectorContext,
    ConnectorError,
    checkFailure,
    type HealthCheck,
    saidOf
} from '@grantgate/connector-sdk'
import { baseUrlOf } from './url.ts'

const TIMEOUT_MS = 10_000

export async function testHttp(ctx: ConnectorContext): Promise<HealthCheck[]> {
    const base = baseUrlOf(ctx.connection.config)

    if (!base) {
        return [
            {
                id: 'settings',
                status: 'fail',
                message:
                    'Set an https:// base URL without a user, query, #fragment, spaces, backslashes or . and .. segments.'
            }
        ]
    }

    const check = (status: HealthCheck['status'], message: string): HealthCheck[] => [
        { id: 'reach', status, message }
    ]
    let response: Response

    try {
        response = await ctx.http(base, {
            method: 'HEAD',
            redirect: 'manual',
            timeoutMs: TIMEOUT_MS,
            operation: 'test',
            signal: ctx.signal
        })
    } catch (error) {
        // What may pass by itself says nothing about the connection (D-11.29).
        return error instanceof ConnectorError
            ? check(error.options.retryable ? 'warn' : 'fail', saidOf(error))
            : check('fail', checkFailure(error, 'reach', ctx.log))
    }

    const { status } = response
    const answered = `${base.host} answered HTTP ${status}`

    // 501 says that HEAD is not implemented, as 405 would: something is there.
    if (status === 429 || (status >= 500 && status !== 501)) {
        return check('warn', `${answered}: it may be down or busy. Test again in a few minutes.`)
    }

    const location = response.headers.get('location')

    if (
        status >= 300 &&
        status < 400 &&
        location !== null &&
        URL.canParse(location, base.href) &&
        new URL(location, base).origin !== base.origin
    ) {
        return check(
            'warn',
            `${answered}, a redirect to another address, which actions do not follow. Set the base URL to the address that answers.`
        )
    }

    return check('ok', `${answered}. Each action sends its own credentials, so this test checks none.`)
}
