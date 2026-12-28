// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// A template action whose repository is a placeholder keeps the literal English suffix for matching, and
// shows the bound repository in Thai.

import { afterEach, describe, expect, it } from 'vitest'
import { chooseLocale } from '../i18n.ts'
import { container, render, scriptedPages, server, settle, type } from './project-pages.fixtures.tsx'

scriptedPages()

const templateExport = {
    kind: 'grant.template',
    exportVersion: 1,
    grantVersion: '0.1.0',
    metadata: {
        id: 'container-web-app',
        name: 'Container web app',
        version: '1.0.0',
        description: 'An image your CI builds.'
    },
    docs: { summary: 'Deploy to staging.' },
    placeholders: {},
    secrets: [],
    document: {}
}

const checked = {
    kind: 'grant.template',
    metadata: { id: 'web-app', name: 'Web app', version: '1.0.0', description: 'Ship a web app.' },
    docs: { summary: 'One button to production.' },
    project: { slug: 'template', name: 'Template' },
    placeholders: [
        {
            name: 'REPO',
            type: 'value',
            description: 'Repository',
            example: 'acme/app',
            pattern: '^\\w+/\\w+$',
            multiple: false,
            optional: false,
            uses: ['document.sources[repo]']
        }
    ],
    secrets: [],
    errors: [],
    warnings: [],
    risks: {
        executors: [
            {
                action: 'deploy',
                label: 'Deploy',
                kind: 'github.workflow_dispatch',
                target: 'workflow deploy.yml in ${REPO}',
                repo: '${REPO}',
                environments: ['production'],
                danger: false
            }
        ],
        hosts: [],
        runners: [{ action: 'deploy', roles: [], users: [], groups: [] }],
        unconfirmed: [],
        approvers: [],
        remoteOptions: [],
        webhooks: [],
        hidingRules: []
    },
    document: {}
}

describe('a repository placeholder in Thai', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('still matches the server suffix and shows the repository typed', async () => {
        server.templateExports['container-web-app'] = templateExport
        server.importCheck = checked
        await chooseLocale('th')
        await render('/import?template=container-web-app')
        await settle()

        const repoLabel = [...container.querySelectorAll('label')].find(
            (label) => label.textContent?.trim() === 'REPO'
        )
        const repo = document.getElementById(repoLabel?.getAttribute('for') ?? '') as HTMLInputElement
        await type(repo, 'acme/shop')
        await settle()

        expect(container.textContent).toContain('workflow deploy.yml ใน acme/shop')
        expect(container.textContent).not.toContain('workflow deploy.yml in ${REPO}')
    })
})
