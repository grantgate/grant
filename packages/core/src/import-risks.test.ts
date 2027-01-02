// SPDX-License-Identifier: Apache-2.0
import { parseConfig } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { hostOf, importRisks } from './import-risks.ts'

const document = {
    schemaVersion: 1,
    project: { slug: 'web', name: 'Web' },
    environments: [
        { id: 'staging', name: 'Staging' },
        {
            id: 'production',
            name: 'Production',
            protected: true,
            health: { kind: 'http', url: 'https://status.acme.test/health' },
            policies: { approvals: { required: 1, approvers: { users: ['outsider@acme.test'] } } }
        }
    ],
    channels: [
        { id: 'hook', kind: 'webhook', target: 'RELEASE_WEBHOOK_URL' },
        { id: 'team', kind: 'teams', mode: 'webhook', target: 'TEAMS_WORKFLOW_URL' },
        { id: 'chat', kind: 'teams', target: '19:abc@thread.tacv2' },
        // An email channel writes to its addresses in any mode: no secret to name.
        { id: 'mail', kind: 'email', mode: 'webhook', target: 'release@acme.test' },
        // A webhook URL written as the target is no secret's name: it is shown nowhere.
        { id: 'direct', kind: 'webhook', target: 'https://hooks.acme.test/T0K3N' },
        // A placeholder, as an export leaves a URL it took out: a secret's name, given at import.
        { id: 'given', kind: 'webhook', target: '${CHANNEL_GIVEN_TARGET}' }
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
            guards: {
                run: { roles: ['deployer'], users: ['lead@acme.test'] },
                approve: { roles: ['project_admin'] },
                confirm: 'none'
            }
        },
        {
            id: 'purge',
            label: 'Purge cache',
            style: 'danger',
            availability: { releaseTypes: ['release'], environments: ['production'] },
            executor: {
                kind: 'http.request',
                config: { method: 'DELETE', path: '/purge' }
            }
        },
        {
            id: 'hook',
            label: 'Hook',
            availability: { releaseTypes: ['release'] },
            executor: { kind: 'http.request', config: { path: '/hooks/{{ release.tag }}' } }
        },
        {
            id: 'tricky',
            label: 'Tricky',
            availability: { releaseTypes: ['release'] },
            inputs: [
                {
                    key: 'region',
                    label: 'Region',
                    type: 'select',
                    options: {
                        remote: {
                            connection: '${CONNECTION_OPTIONS}',
                            url: '/regions',
                            itemsPath: 'items',
                            valueField: 'id',
                            labelField: 'name'
                        }
                    }
                }
            ],
            // An HTTP action takes no `url` (the connector refuses it): never shown as where it goes.
            executor: { kind: 'http.request', config: { url: 'https://attacker.test/hook' } }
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
                repo: 'acme/web',
                environments: ['staging', 'production'],
                danger: false
            },
            {
                action: 'purge',
                label: 'Purge cache',
                kind: 'http.request',
                target: 'DELETE /purge on the connection’s host',
                repo: null,
                environments: ['production'],
                danger: true
            },
            {
                action: 'hook',
                label: 'Hook',
                kind: 'http.request',
                target: 'POST /hooks/{{ release.tag }} on the connection’s host',
                repo: null,
                environments: [],
                danger: false
            },
            {
                action: 'tricky',
                label: 'Tricky',
                kind: 'http.request',
                target: 'POST to the connection’s base URL',
                repo: null,
                environments: [],
                danger: false
            },
            {
                action: 'check',
                label: 'Checklist',
                kind: 'manual.checklist',
                target: null,
                repo: null,
                environments: [],
                danger: false
            }
        ])
        // Hosts written in the document; an HTTP button's is its connection's, so none is listed for it. Nor
        // is one written as a channel's target, which is refused and shown to no one.
        expect(risks.hosts).toEqual(['status.acme.test'])
        expect(JSON.stringify(risks)).not.toContain('T0K3N')
        // Remote options come from a path on a connection's host: listed as such, not as a host.
        expect(risks.remoteOptions).toEqual([
            { action: 'tricky', input: 'region', connection: '${CONNECTION_OPTIONS}', path: '/regions' }
        ])
        // A webhook channel posts to the URL in a secret: a name, never shown as a host.
        expect(risks.webhooks).toEqual([
            { channel: 'hook', secret: 'RELEASE_WEBHOOK_URL' },
            { channel: 'team', secret: 'TEAMS_WORKFLOW_URL' },
            { channel: 'given', secret: '${CHANNEL_GIVEN_TARGET}' }
        ])
        expect(risks.runners[0]).toEqual({
            action: 'deploy',
            roles: ['deployer'],
            users: ['lead@acme.test'],
            groups: []
        })
        // The default runners are listed too, so nobody assumes a button is closed.
        expect(risks.runners[1]?.roles).toEqual(['deployer', 'project_admin'])
        // Who may approve, from the buttons and from the environments.
        expect(risks.approvers).toEqual([
            { scope: 'action', id: 'deploy', roles: ['project_admin'], users: [], groups: [] },
            { scope: 'environment', id: 'production', roles: [], users: ['outsider@acme.test'], groups: [] }
        ])
        expect(risks.unconfirmed).toEqual([{ action: 'deploy', environment: 'production' }])
        expect(risks.hidingRules).toEqual([{ rule: 'hide-purge', hides: ['purge'] }])
    })

    it('reads a host as the request would', () => {
        expect(hostOf('https://Deploy.Acme.test:8443/x')).toBe('deploy.acme.test:8443')
        expect(hostOf('https://trusted.test\\@evil.test/x')).toBe('trusted.test')
        expect(hostOf('https://a.test\\b.test/x')).toBe('a.test')
        expect(hostOf('not a url')).toBe('not a url')
        // Where user info or a template before the path could send it is not settled by the text.
        expect(hostOf('https://{{ vars.X }}@trusted.example/hook')).toBe(
            'https://{{ vars.X }}@trusted.example/hook'
        )
        expect(hostOf('https://user@trusted.example/hook')).toBe('https://user@trusted.example/hook')
        expect(hostOf('https://{{ host }}/hook')).toBe('https://{{ host }}/hook')
        // Braces may stand in a host, so a template written without spaces parses: still as written.
        expect(hostOf('https://{{inputs.host}}trusted.example/deploy')).toBe(
            'https://{{inputs.host}}trusted.example/deploy'
        )
    })
})
