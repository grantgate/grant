// SPDX-License-Identifier: Apache-2.0
// HTTP request connector (.plan/11 §18).

import { type ConnectorModule, helpSaid, SDK_VERSION, said } from '@grantgate/connector-sdk'
import { validateHttpRequest } from './config.ts'
import { httpExecutor } from './executor.ts'
import { HTTP_REQUEST_SETTINGS } from './settings.ts'
import { testHttp } from './test.ts'

export { validateHttpRequest } from './config.ts'
export { httpExecutor } from './executor.ts'

export const http: ConnectorModule = {
    manifest: {
        id: 'http',
        version: '0.0.0',
        displayName: 'HTTP request',
        capabilities: ['executor'],
        sdkVersion: SDK_VERSION,
        connection: {
            fields: [
                {
                    key: 'baseUrl',
                    label: 'Base URL',
                    ...helpSaid(
                        said('connection_help.http.base_url', {
                            message:
                                'Every action of this connection sends its request here, or to a path it adds. https only, on port 443 or 8443. Changing it needs every secret typed again: they are sent here.'
                        })
                    ),
                    type: 'url',
                    required: true,
                    example: 'https://deploy.example.com/api',
                    sendsSecrets: ['*']
                }
            ],
            secrets: [],
            otherSecrets: helpSaid(
                said('connection_help.http.other_secrets', {
                    message:
                        'Secrets your actions use in headers or auth, by name: API_TOKEN is written {{ secrets.API_TOKEN }}.'
                })
            ),
            setup: { kind: 'form' }
        },
        executors: [
            {
                kind: 'http.request',
                displayName: 'HTTP request',
                description: 'Sends one request to the connection’s base URL.',
                mapping: { target: 'body', valueType: 'json', secretsAllowed: 'headers_auth' },
                resultModes: ['callback', 'manual', 'fire_and_forget'],
                defaultResultMode: 'callback',
                supportsCancel: false,
                supportsStatus: false,
                correlation: 'none',
                snippet: false,
                settings: HTTP_REQUEST_SETTINGS
            }
        ]
    },
    create: (ctx) => ({ executors: { 'http.request': httpExecutor(ctx) } }),
    validators: { 'http.request': validateHttpRequest },
    test: testHttp
}

export const manifest = http.manifest
