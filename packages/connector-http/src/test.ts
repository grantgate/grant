// SPDX-License-Identifier: Apache-2.0
// Testing an HTTP connection (.plan/11 §5.2): that its base URL is one Grant may reach and that something
// answers there. Only headers are asked for, without credentials: those belong to each action.

import {
    type ConnectorContext,
    ConnectorError,
    checkFailure,
    checkSaid,
    type HealthCheck,
    said
} from '@grantgate/connector-sdk'
import { baseUrlOf } from './url.ts'

const TIMEOUT_MS = 10_000

export async function testHttp(ctx: ConnectorContext): Promise<HealthCheck[]> {
    const base = baseUrlOf(ctx.connection.config)

    if (!base) {
        const why = said('connection_check.http.base_url', {
            message:
                'Set an https:// base URL without a user, query, #fragment, spaces, backslashes or . and .. segments.'
        })

        return [{ id: 'settings', status: 'fail', ...why }]
    }

    const check = (
        status: HealthCheck['status'],
        why: Pick<HealthCheck, 'message' | 'words'>
    ): HealthCheck[] => [{ id: 'reach', status, ...why }]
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
            ? check(error.options.retryable ? 'warn' : 'fail', checkSaid(error))
            : check('fail', checkFailure(error, 'reach', ctx.log))
    }

    const { status } = response
    const params = { host: base.host, status }
    const answered = `${base.host} answered HTTP ${status}`

    // 501 says that HEAD is not implemented, as 405 would: something is there.
    if (status === 429 || (status >= 500 && status !== 501)) {
        return check(
            'warn',
            said('connection_check.http.busy', {
                params,
                message: `${answered}: it may be down or busy. Test again in a few minutes.`
            })
        )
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
            said('connection_check.http.redirect', {
                params,
                message: `${answered}, a redirect to another address, which actions do not follow. Set the base URL to the address that answers.`
            })
        )
    }

    return check(
        'ok',
        said('connection_check.http.answers', {
            params,
            message: `${answered}. Each action sends its own credentials, so this test checks none.`
        })
    )
}
