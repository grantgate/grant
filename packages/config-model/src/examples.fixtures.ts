// SPDX-License-Identifier: Apache-2.0
// The example projects of .plan/03 §23 as authored documents (defaults left out), used by the tests.

export const minimal = {
    schemaVersion: 1,
    project: { slug: 'docs-site', name: 'Docs site' },
    sources: [{ id: 'repo', connection: '${CONNECTION_GITHUB}', kind: 'github', repo: 'acme/docs' }],
    environments: [{ id: 'production', name: 'Production' }],
    releaseTypes: [
        {
            id: 'site',
            name: 'Site',
            detection: { sources: [{ kind: 'scm_tag', source: 'repo' }] },
            matching: { tagPattern: { syntax: 'glob', value: 'v*.*.*' } }
        }
    ],
    actions: [
        {
            id: 'deploy',
            label: 'Deploy',
            style: 'primary',
            availability: { releaseTypes: ['site'], environments: ['production'] },
            executor: {
                connection: '${CONNECTION_GITHUB}',
                kind: 'github.workflow_dispatch',
                config: { workflow: 'deploy.yml' }
            },
            mapping: { release_tag: '{{ release.tag }}', requested_by: '{{ actor.email }}' }
        }
    ]
}

const shipResult = {
    mode: 'provider_status',
    titles: { succeeded: 'EAS dispatch succeeded', failed: 'EAS dispatch failed' },
    note: 'EAS runs from here. Watch the EAS workflow for the build and submission.'
}

export const mobile = {
    schemaVersion: 1,
    project: {
        slug: 'acme-mobile',
        name: 'Acme Mobile',
        icon: 'smartphone',
        timezone: 'Asia/Bangkok',
        defaultChannel: 'releases'
    },
    sources: [
        {
            id: 'monorepo',
            connection: '${CONNECTION_GITHUB}',
            kind: 'github',
            repo: 'acme/mobile',
            defaultBranch: 'develop'
        }
    ],
    environments: [
        {
            id: 'production',
            name: 'Production',
            color: 'orange',
            protected: true,
            policies: { approvals: { required: 0 } }
        }
    ],
    releaseTypes: [
        {
            id: 'mobile',
            name: 'Mobile app',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { syntax: 'glob', value: 'mobile-v*.*.*' } },
            version: { scheme: 'semver' },
            fields: [{ key: 'runtime_version', label: 'Runtime version', type: 'text', from: 'artifact' }],
            enrich: { commits: true, authors: true, pullRequests: true }
        }
    ],
    actions: [
        {
            id: 'ota',
            label: 'Publish OTA update',
            icon: 'cloud-upload',
            style: 'primary',
            availability: { releaseTypes: ['mobile'], environments: ['production'] },
            executor: {
                connection: '${CONNECTION_GITHUB}',
                kind: 'github.workflow_dispatch',
                config: { workflow: 'mobile-deploy-prod.yml', ref: 'develop' }
            },
            mapping: { release_tag: '{{ release.tag }}', requested_by: '{{ actor.email }}', action: 'ota' },
            guards: { run: { roles: ['deployer', 'project_admin'] }, confirm: 'dialog' },
            lock: { scope: 'release', group: 'ship' },
            result: shipResult
        },
        {
            id: 'native',
            label: 'Build native and submit',
            icon: 'smartphone',
            availability: { releaseTypes: ['mobile'], environments: ['production'] },
            executor: {
                connection: '${CONNECTION_GITHUB}',
                kind: 'github.workflow_dispatch',
                config: { workflow: 'mobile-deploy-prod.yml', ref: 'develop' }
            },
            mapping: {
                release_tag: '{{ release.tag }}',
                requested_by: '{{ actor.email }}',
                action: 'native'
            },
            guards: { confirm: 'dialog' },
            lock: { scope: 'release', group: 'ship' },
            result: shipResult
        }
    ],
    rules: [
        {
            id: 'new-runtime-native',
            name: 'New runtime needs native build',
            when: 'release.version.patch == 0',
            then: { recommend: 'native', warn: ['ota'] },
            reason: 'A patch of 0 opens a new runtimeVersion; no installed binary can accept an OTA for it yet'
        },
        {
            id: 'otherwise-ota',
            name: 'Otherwise OTA',
            when: 'release.version.patch != 0',
            then: { recommend: 'ota' },
            reason: 'Same runtime, an OTA reaches users right away'
        }
    ],
    channels: [
        {
            id: 'releases',
            connection: '${CONNECTION_CHAT}',
            kind: 'google_chat',
            target: '${RELEASE_SPACE}',
            mode: 'app'
        }
    ]
}

const hours = [['09:00', '18:00']]

export const web = {
    schemaVersion: 1,
    project: {
        slug: 'shop-web',
        name: 'Shop web',
        icon: 'globe',
        timezone: 'Asia/Bangkok',
        defaultChannel: 'releases'
    },
    sources: [
        {
            id: 'web',
            connection: '${CONNECTION_GITHUB}',
            kind: 'github',
            repo: 'acme/shop-web',
            defaultBranch: 'main'
        }
    ],
    environments: [
        { id: 'staging', name: 'Staging', color: 'amber' },
        {
            id: 'production',
            name: 'Production',
            color: 'orange',
            protected: true,
            policies: {
                approvals: {
                    required: 1,
                    preventSelfApproval: true,
                    approvers: { roles: ['approver', 'project_admin'] },
                    expiresAfter: '8h'
                },
                freeze: [{ id: 'weekend', cron: '0 18 * * FRI', duration: '62h', reason: 'Weekend freeze' }],
                businessHours: {
                    days: { mon: hours, tue: hours, wed: hours, thu: hours, fri: [['09:00', '16:00']] },
                    outside: 'break_glass'
                },
                stepUp: true
            },
            health: { kind: 'http', url: 'https://shop.example.com/healthz' }
        }
    ],
    releaseTypes: [
        {
            id: 'image',
            name: 'Container image',
            detection: { sources: [{ kind: 'ci_run', source: 'web', workflow: 'build-image.yml' }] },
            matching: { tagPattern: { syntax: 'glob', value: 'v*.*.*' }, branches: ['main'] },
            fields: [
                { key: 'image', label: 'Image', type: 'image_ref', required: true, from: 'image' },
                {
                    key: 'migration',
                    label: 'DB migration',
                    type: 'enum',
                    options: ['none', 'additive', 'breaking'],
                    from: 'migration'
                }
            ]
        }
    ],
    actions: [
        {
            id: 'deploy',
            label: 'Deploy',
            icon: 'rocket',
            style: 'primary',
            availability: { releaseTypes: ['image'], environments: ['staging', 'production'] },
            executor: {
                connection: '${CONNECTION_GITHUB}',
                kind: 'github.workflow_dispatch',
                config: { workflow: 'deploy.yml' }
            },
            mapping: {
                image: '{{ release.fields.image }}',
                environment: '{{ environment.id }}',
                requested_by: '{{ actor.email }}'
            },
            guards: { confirm: 'dialog', freeze: 'break_glass' },
            lock: { scope: 'environment', group: 'deploy' },
            result: { mode: 'callback', timeout: '45m' }
        },
        {
            id: 'rollback',
            label: 'Roll back',
            icon: 'undo-2',
            style: 'danger',
            availability: { releaseTypes: ['image'], environments: ['production'] },
            inputs: [
                {
                    key: 'target',
                    label: 'Roll back to',
                    type: 'release',
                    required: true,
                    filter: { deployedTo: ['production'] }
                },
                { key: 'reason', label: 'Reason', type: 'textarea', required: true }
            ],
            executor: {
                connection: '${CONNECTION_GITHUB}',
                kind: 'github.workflow_dispatch',
                config: { workflow: 'deploy.yml' }
            },
            mapping: {
                image: '{{ inputs.target.fields.image }}',
                environment: 'production',
                requested_by: '{{ actor.email }}',
                reason: '{{ inputs.reason | truncate(200) }}'
            },
            guards: { confirm: 'typed', approvals: { required: 0 } },
            lock: { scope: 'environment', group: 'deploy' },
            rerun: 'always',
            result: { mode: 'callback', timeout: '45m' }
        },
        {
            id: 'smoke-check',
            label: 'Mark smoke test',
            icon: 'list-checks',
            availability: { releaseTypes: ['image'], environments: ['production'] },
            executor: {
                kind: 'manual.checklist',
                config: {
                    items: [
                        { id: 'login', text: 'Log in with a test account' },
                        { id: 'checkout', text: 'Complete a test checkout' }
                    ]
                }
            },
            lock: { scope: 'none' },
            result: { mode: 'manual', timeout: '1h' }
        }
    ],
    rules: [
        {
            id: 'breaking-migration',
            name: 'Breaking migrations need two approvals',
            when: "has(release.fields.migration) && release.fields.migration == 'breaking'",
            appliesTo: { environments: ['production'] },
            then: { requireApproval: ['deploy'], warn: ['deploy'] },
            reason: 'This release contains a breaking database migration'
        }
    ],
    routing: [
        {
            id: 'prod-failures',
            when: "event.environment.id == 'production' && event.status in ['failed', 'timed_out', 'dispatch_failed']",
            channels: ['oncall', 'releases'],
            stop: true
        }
    ],
    channels: [
        { id: 'releases', connection: '${CONNECTION_SLACK}', kind: 'slack', target: '${RELEASES_CHANNEL}' },
        { id: 'oncall', connection: '${CONNECTION_SLACK}', kind: 'slack', target: '${ONCALL_CHANNEL}' }
    ]
}

export const EXAMPLES = { minimal, mobile, web } as const
