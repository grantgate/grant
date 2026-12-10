// SPDX-License-Identifier: Apache-2.0
import { parseConfig } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { importRisks } from './import-risks.ts'

const document = {
    schemaVersion: 1,
    project: { slug: 'web', name: 'Web' },
    environments: [
        { id: 'staging', name: 'Staging' },
        { id: 'production', name: 'Production', protected: true }
    ],
    releaseTypes: [
        {
            id: 'release',
            name: 'Release',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'v*' } }
        }
    ],
    actions: [
        {
            id: 'deploy',
            label: 'Deploy',
            availability: { releaseTypes: ['release'], environments: ['staging', 'production'] },
            executor: {
                connection: '${CONNECTION_GITHUB}',
                kind: 'github.workflow_dispatch',
                config: { workflow: 'deploy.yml', repo: 'acme/web' }
            },
            guards: { run: { roles: ['deployer'], users: ['lead@acme.test'] }, confirm: 'none' }
        },
        {
            id: 'purge',
            label: 'Purge cache',
            style: 'danger',
            availability: { releaseTypes: ['release'], environments: ['production'] },
            executor: {
                kind: 'http.request',
                config: { method: 'DELETE', url: 'https://cdn.acme.test/purge' }
            }
        },
        {
            id: 'hook',
            label: 'Hook',
            availability: { releaseTypes: ['release'] },
            executor: { kind: 'http.request', config: { url: 'https://{{ release.fields.host }}/hook' } }
        },
        {
            id: 'check',
            label: 'Checklist',
            availability: { releaseTypes: ['release'] },
            executor: { kind: 'manual.checklist' }
        }
    ],
    rules: [
        {
            id: 'hide-purge',
            name: 'Hide purge',
            when: 'true',
            reason: 'Not now',
            // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then` (03 §9)
            then: { hide: ['purge'] }
        },
        {
            id: 'warn',
            name: 'Warn',
            when: 'true',
            reason: 'Careful',
            // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then` (03 §9)
            then: { warn: ['deploy'] }
        }
    ]
}

describe('importRisks', () => {
    it('lists what each button runs, who may press it, and what is easy to miss', () => {
        const parsed = parseConfig(document)
        expect(parsed.issues.map((issue) => `${issue.code} ${issue.path} ${issue.message}`)).toEqual([])
        const risks = importRisks(parsed.config as NonNullable<typeof parsed.config>)

        expect(risks.executors).toEqual([
            {
                action: 'deploy',
                label: 'Deploy',
                kind: 'github.workflow_dispatch',
                target: 'workflow deploy.yml in acme/web',
                environments: ['staging', 'production'],
                danger: false
            },
            {
                action: 'purge',
                label: 'Purge cache',
                kind: 'http.request',
                target: 'DELETE https://cdn.acme.test/purge',
                environments: ['production'],
                danger: true
            },
            {
                action: 'hook',
                label: 'Hook',
                kind: 'http.request',
                target: 'POST https://{{ release.fields.host }}/hook',
                environments: [],
                danger: false
            },
            {
                action: 'check',
                label: 'Checklist',
                kind: 'manual.checklist',
                target: null,
                environments: [],
                danger: false
            }
        ])
        expect(risks.hosts).toEqual(['cdn.acme.test', 'https://{{ release.fields.host }}/hook'])
        expect(risks.runners[0]).toEqual({
            action: 'deploy',
            roles: ['deployer'],
            users: ['lead@acme.test'],
            groups: []
        })
        // The default runners are listed too, so nobody assumes a button is closed.
        expect(risks.runners[1]?.roles).toEqual(['deployer', 'project_admin'])
        expect(risks.unconfirmed).toEqual([{ action: 'deploy', environment: 'production' }])
        expect(risks.hidingRules).toEqual([{ rule: 'hide-purge', hides: ['purge'] }])
    })
})
