// SPDX-License-Identifier: Apache-2.0
// GitHub connector (.plan/11 §17).

import { type ConnectorModule, helpSaid, SDK_VERSION, said } from '@grantgate/connector-sdk'
import { validateWorkflowDispatch, workflowDispatchExecutor } from './executor.ts'
import { githubInbound } from './inbound.ts'
import { GRANT_CONTEXT_INPUT, MAX_INPUTS } from './limits.ts'
import { GITHUB_LOOKUPS, githubLookup } from './lookups.ts'
import { WORKFLOW_DISPATCH_SETTINGS } from './settings.ts'
import { snippet } from './snippet.ts'
import { testGitHub } from './test.ts'

export { parseConnectionConfig } from './client.ts'
export { DISPATCH_REFUSALS, validateWorkflowDispatch } from './executor.ts'
export { GRANT_CONTEXT_INPUT, MAX_INPUT_BYTES, MAX_INPUTS } from './limits.ts'
export { snippet } from './snippet.ts'
export { mapWorkflowRun } from './status.ts'

export const github: ConnectorModule = {
    manifest: {
        id: 'github',
        version: '0.0.0',
        displayName: 'GitHub',
        capabilities: ['scm', 'executor', 'inbound', 'release_source'],
        sdkVersion: SDK_VERSION,
        // An existing GitHub App (11 §17.2); creating one from a manifest comes with the redirect setup.
        connection: {
            fields: [
                {
                    key: 'clientId',
                    label: 'Client ID',
                    ...helpSaid(
                        said('connection_help.github.client_id', {
                            message:
                                'On the GitHub App’s settings page, under About. Grant signs in as the App with it.'
                        })
                    ),
                    type: 'text',
                    required: true,
                    example: 'Iv23liAbCdEf123456'
                },
                {
                    key: 'appId',
                    label: 'App ID',
                    ...helpSaid(
                        said('connection_help.github.app_id', {
                            message: 'On the GitHub App’s settings page, under About.'
                        })
                    ),
                    type: 'number',
                    example: '123456'
                },
                {
                    key: 'apiUrl',
                    label: 'API URL',
                    ...helpSaid(
                        said('connection_help.github.api_url', {
                            message:
                                'Leave empty for github.com. For GitHub Enterprise Server, its API root. Changing it needs the private key again: tokens signed with it are sent here.'
                        })
                    ),
                    type: 'url',
                    example: 'https://ghe.example.com/api/v3',
                    sendsSecrets: ['PRIVATE_KEY']
                },
                {
                    key: 'webUrl',
                    label: 'Web URL',
                    ...helpSaid(
                        said('connection_help.github.web_url', {
                            message: 'Leave empty for github.com. For GitHub Enterprise Server, its address.'
                        })
                    ),
                    type: 'url',
                    example: 'https://ghe.example.com'
                }
            ],
            secrets: [
                {
                    name: 'PRIVATE_KEY',
                    label: 'Private key',
                    ...helpSaid(
                        said('connection_help.github.private_key', {
                            message:
                                'Generate one at the bottom of the GitHub App’s settings page and paste the whole .pem file.'
                        })
                    ),
                    required: true,
                    multiline: true
                },
                {
                    name: 'WEBHOOK_SECRET',
                    label: 'Webhook secret',
                    ...helpSaid(
                        said('connection_help.github.webhook_secret', {
                            message:
                                'Not needed yet: Grant receives no webhooks from GitHub. It asks GitHub for a run’s status.'
                        })
                    )
                }
            ],
            setup: { kind: 'form' }
        },
        executors: [
            {
                kind: 'github.workflow_dispatch',
                displayName: 'GitHub Actions workflow',
                description: 'Starts a workflow_dispatch workflow and follows its run.',
                mapping: {
                    target: 'inputs',
                    valueType: 'string',
                    maxKeys: MAX_INPUTS,
                    adds: [{ key: GRANT_CONTEXT_INPUT, setting: 'includeGrantContext' }],
                    secretsAllowed: 'none',
                    lookup: {
                        resource: 'workflow_inputs',
                        params: { repo: 'repo', workflow: 'workflow', ref: 'ref' }
                    }
                },
                resultModes: ['provider_status', 'callback', 'manual', 'fire_and_forget'],
                defaultResultMode: 'provider_status',
                supportsCancel: true,
                supportsStatus: true,
                correlation: 'run_details',
                snippet: true,
                settings: WORKFLOW_DISPATCH_SETTINGS
            }
        ],
        lookups: GITHUB_LOOKUPS
    },
    create: (ctx) => ({
        executors: { 'github.workflow_dispatch': workflowDispatchExecutor(ctx) },
        inbound: githubInbound(ctx),
        lookup: (resource, params) => githubLookup(ctx, resource, params)
    }),
    validators: { 'github.workflow_dispatch': validateWorkflowDispatch },
    snippets: { 'github.workflow_dispatch': snippet },
    test: testGitHub
}

export const manifest = github.manifest
