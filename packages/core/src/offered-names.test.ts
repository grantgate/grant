// SPDX-License-Identifier: Apache-2.0
// The names the dashboard offers for a template are ones publishing takes.

import { offeredNames, SCHEMA_VERSION } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { checkConfig, DEFAULT_GUARDRAILS } from './config-check.ts'

const HTTP = '0193f2c4-0000-7000-8000-0000000000aa'
const connections = new Map([
    [HTTP, { kind: 'http', capabilities: ['executor'], executorKinds: ['http.request'] }]
])
const options = { static: [{ value: 'a', label: 'A' }] }
const input = (key: string, type: string, more: Record<string, unknown> = {}) => ({
    key,
    label: key,
    type,
    required: true,
    ...more
})
const field = (key: string, type = 'text') => ({ key, label: key, type, required: true })

const inputs = [
    input('ticket', 'text'),
    input('notes', 'textarea'),
    input('replicas', 'number'),
    input('dry_run', 'boolean'),
    input('tier', 'select', { options }),
    input('regions', 'multiselect', { options }),
    input('when', 'datetime'),
    input('from', 'release'),
    input('where', 'environment'),
    input('who', 'user'),
    input('api_key', 'secret')
]
const documentOf = (environments: string[] = ['staging'], mapping: Record<string, string> = {}) => ({
    schemaVersion: SCHEMA_VERSION,
    project: { slug: 'web', name: 'Web' },
    variables: [{ key: 'REGION', value: 'eu' }],
    environments: [{ id: 'staging', name: 'Staging' }],
    releaseTypes: [
        {
            id: 'web',
            name: 'Web',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'v*' } },
            fields: [field('image'), field('meta', 'json')]
        },
        {
            id: 'other',
            name: 'Other',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'o*' } },
            fields: [field('elsewhere')]
        }
    ],
    actions: [
        {
            id: 'deploy',
            label: 'Deploy',
            availability: { releaseTypes: ['web'], environments },
            inputs,
            executor: { connection: HTTP, kind: 'http.request', config: { path: '/deploy' } },
            mapping
        }
    ]
})
const offered = (document: ReturnType<typeof documentOf>) =>
    offeredNames(document, document.actions[0]).flatMap(({ names }) => names)

/** What publishing says of a mapping that sends each name offered, leaving aside what is not about names. */
const findings = (environments?: string[]) => {
    const names = offered(documentOf(environments))
    const mapping = Object.fromEntries(names.map((name, at) => [`k${at}`, `{{ ${name} }}`]))
    const { errors, warnings } = checkConfig(documentOf(environments, mapping), {
        connections,
        guardrails: DEFAULT_GUARDRAILS,
        transfer: false
    })

    return [...errors, ...warnings]
        .filter(({ code, path }) => path.includes('mapping') || /^(TPL|CFG-10)/.test(code))
        .map(({ code, path, message }) => `${code} ${path} ${message}`)
}

describe('the names offered for a template', () => {
    it('are all taken by publishing', () => {
        expect(findings()).toEqual([])
        expect(findings([])).toEqual([])
    })
})
