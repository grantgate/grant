// SPDX-License-Identifier: Apache-2.0
// Testing a GitHub connection (.plan/11 §5.2, §17): its settings, that the App signs in with the stored key,
// where it is installed, and whether GitHub's events can be checked. Each check says how to fix it.

import { type ConnectorContext, ConnectorError, type HealthCheck } from '@grantgate/connector-sdk'
import { GitHubClient } from './client.ts'

const said = (error: unknown) =>
    `${(error as Error).message} ${error instanceof ConnectorError ? (error.options.hint ?? '') : ''}`.trim()

export async function testGitHub(ctx: ConnectorContext): Promise<HealthCheck[]> {
    let client: GitHubClient

    try {
        client = new GitHubClient(ctx)
    } catch (error) {
        return [{ id: 'settings', status: 'fail', message: said(error) }]
    }

    let jwt: string

    try {
        jwt = await client.appJwt({ fresh: true })
    } catch (error) {
        return [{ id: 'private_key', status: 'fail', message: said(error) }]
    }

    const checks: HealthCheck[] = []
    const app = await client.request('/app', { operation: 'Signing in as the GitHub App', token: jwt })

    if (!app.ok) {
        const error = await ConnectorError.fromResponse(app, 'Signing in as the GitHub App', {
            now: ctx.clock.now(),
            ...(app.status === 401 && {
                message: 'GitHub refused the App credentials.',
                hint: 'Check the Client ID, and paste a current private key from the App’s settings page.'
            })
        })

        return [{ id: 'sign_in', status: 'fail', message: said(error) }]
    }

    const { name, slug } = (await app.json()) as { name?: string; slug?: string }

    checks.push({
        id: 'sign_in',
        status: 'ok',
        message: `Signs in as the GitHub App ${name ?? slug ?? ''}.`.trim()
    })

    const installed = await client.request('/app/installations', {
        operation: 'Listing the GitHub App installations',
        token: jwt
    })

    if (installed.ok) {
        const accounts = ((await installed.json()) as Array<{ account?: { login?: string } }>)
            .map((each) => each.account?.login)
            .filter((login): login is string => typeof login === 'string')

        checks.push(
            accounts.length > 0
                ? { id: 'installed', status: 'ok', message: `Installed on ${accounts.join(', ')}.` }
                : {
                      id: 'installed',
                      status: 'warn',
                      message:
                          'The App is not installed anywhere yet: install it on the repositories whose workflows Grant runs.'
                  }
        )
    } else {
        const error = await ConnectorError.fromResponse(installed, 'Listing the GitHub App installations', {
            now: ctx.clock.now()
        })

        checks.push({ id: 'installed', status: 'warn', message: said(error) })
    }

    if ((await ctx.secrets.getOptional('WEBHOOK_SECRET')) === undefined) {
        checks.push({
            id: 'webhook_secret',
            status: 'warn',
            message:
                'Without the webhook secret Grant cannot check what GitHub sends, so it ignores it. Set it to the secret under Webhook on the App’s settings page.'
        })
    }

    return checks
}
