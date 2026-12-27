// SPDX-License-Identifier: Apache-2.0
// The settings of an `http.request` action, declared for a form (.plan/11 §18.2–18.3). What a config must
// hold is for `validateHttpRequest` to say.

import type { ExecutorSetting } from '@grantgate/connector-sdk'
import { DEFAULT_SUCCESS_CODES, DEFAULT_TIMEOUT_MS, MAX_LINKS, MAX_TIMEOUT_MS, METHODS } from './config.ts'

const SECRET_EXAMPLE = '{{ secrets.API_TOKEN }}'

export const HTTP_REQUEST_SETTINGS: readonly ExecutorSetting[] = [
    {
        key: 'method',
        label: 'Method',
        help: 'A GET request sends no body, so its action takes no mapping.',
        type: 'choice',
        options: METHODS,
        default: 'POST'
    },
    {
        key: 'path',
        label: 'Path',
        help: 'Added to the connection’s base URL, from one /. Left out, the request goes to the base URL as it is.',
        type: 'text',
        template: true,
        example: '/deployments'
    },
    {
        key: 'headers',
        label: 'Headers',
        help: 'A value may read a secret, such as {{ secrets.API_TOKEN }}. Grant sets Content-Type, User-Agent and some others itself.',
        type: 'map',
        template: true,
        secrets: 'allowed',
        example: { 'X-Request-Source': 'grant' }
    },
    {
        key: 'auth',
        label: 'Authentication',
        help: 'How the request signs in to the target.',
        type: 'group',
        default: { type: 'none' },
        fields: [
            {
                key: 'type',
                label: 'Type',
                help: 'bearer and basic set the Authorization header; header puts a secret in a header you name.',
                type: 'choice',
                required: true,
                options: ['none', 'bearer', 'basic', 'header'],
                example: 'bearer'
            },
            {
                key: 'username',
                label: 'Username',
                help: 'Without a colon.',
                type: 'text',
                required: true,
                template: true,
                secrets: 'allowed',
                example: 'deployer',
                when: { key: 'type', is: ['basic'] }
            },
            {
                key: 'name',
                label: 'Header name',
                help: 'The header that carries the secret.',
                type: 'text',
                required: true,
                example: 'X-Api-Key',
                when: { key: 'type', is: ['header'] }
            },
            {
                key: 'secret',
                label: 'Secret',
                help: `A secret of the project, such as ${SECRET_EXAMPLE}: the configuration holds none.`,
                type: 'text',
                required: true,
                template: true,
                secrets: 'required',
                example: SECRET_EXAMPLE,
                when: { key: 'type', is: ['bearer', 'basic', 'header'] }
            }
        ]
    },
    {
        key: 'contentType',
        label: 'Body format',
        help: 'How the mapped values are sent.',
        type: 'choice',
        options: ['json', 'form'],
        default: 'json'
    },
    {
        key: 'timeoutMs',
        label: 'Timeout (milliseconds)',
        help: `How long to wait for the answer: at most ${MAX_TIMEOUT_MS}.`,
        type: 'number',
        default: DEFAULT_TIMEOUT_MS
    },
    {
        key: 'success',
        label: 'Success',
        help: 'Which answers mean that the target took the request.',
        type: 'group',
        default: { statusCodes: DEFAULT_SUCCESS_CODES },
        fields: [
            {
                key: 'statusCodes',
                label: 'Statuses',
                help: `A range such as ${DEFAULT_SUCCESS_CODES}. A list of statuses is written as JSON.`,
                type: 'text',
                default: DEFAULT_SUCCESS_CODES
            }
        ]
    },
    {
        key: 'runRef',
        label: 'Run at the target',
        help: 'Where the answer names what it started, for the run to show.',
        type: 'group',
        fields: [
            {
                key: 'pointer',
                label: 'Id',
                help: 'A JSON Pointer to the id in the answer.',
                type: 'text',
                required: true,
                template: true,
                example: '/id'
            },
            {
                key: 'urlPointer',
                label: 'Link',
                help: 'A JSON Pointer to the address of the run in the answer.',
                type: 'text',
                template: true,
                example: '/url'
            }
        ]
    },
    {
        key: 'links',
        label: 'Links',
        help: `Links taken from the answer and shown on the run: at most ${MAX_LINKS}.`,
        type: 'list',
        fields: [
            {
                key: 'label',
                label: 'Label',
                help: 'At most 100 characters.',
                type: 'text',
                required: true,
                template: true,
                example: 'Logs'
            },
            {
                key: 'pointer',
                label: 'Address',
                help: 'A JSON Pointer to the address in the answer.',
                type: 'text',
                required: true,
                template: true,
                example: '/links/logs'
            }
        ]
    },
    {
        key: 'includeGrantContext',
        label: 'Send grant_context',
        help: 'Sends the X-Grant-Context header. The callback result mode needs it.',
        type: 'boolean',
        default: true
    },
    {
        key: 'retryOnConnectError',
        label: 'Retry when unreachable',
        help: 'Tries again when the request certainly never left Grant.',
        type: 'boolean',
        default: true
    }
]
