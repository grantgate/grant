// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Importing an export as a new project, against the scripted server (04 §17.2, 09 D-09.28).

import { act } from 'react'
import { describe, expect, it } from 'vitest'
import {
    alert,
    button,
    container,
    press,
    render,
    scriptedPages,
    sent,
    server,
    settle,
    type
} from './project-pages.fixtures.tsx'

scriptedPages()

const envelope = { kind: 'grant.template', exportVersion: 1, grantVersion: '0.1.0', document: {} }

/** What the server says of the export above: a template with values to give and a deploy to read. */
const checked = (change: Record<string, unknown> = {}) => ({
    kind: 'grant.template',
    metadata: { id: 'web-app', name: 'Web app', version: '1.0.0', description: 'Ship a web app.' },
    docs: { summary: 'One button to production.' },
    project: { slug: 'template', name: 'Template' },
    placeholders: [
        {
            name: 'CONNECTION_GITHUB',
            type: 'connection',
            description: 'GitHub',
            uses: ['document.sources[repo]']
        },
        {
            name: 'REPO',
            type: 'value',
            description: 'Repository',
            example: 'acme/app',
            pattern: '^\\w+/\\w+$',
            multiple: false,
            optional: false,
            uses: []
        },
        {
            name: 'REGION',
            type: 'value',
            description: '',
            options: ['eu', 'us'],
            default: 'eu',
            multiple: false,
            optional: false,
            uses: []
        },
        {
            name: 'RUNNERS',
            type: 'value',
            description: 'Who deploys',
            format: 'email',
            multiple: true,
            optional: true,
            uses: []
        },
        { name: 'NOTE', type: 'value', description: '', multiple: false, optional: true, uses: [] }
    ],
    secrets: [{ name: 'DEPLOY_TOKEN', description: 'Deploy hook token' }],
    risks: {
        executors: [
            {
                action: 'deploy',
                label: 'Deploy',
                kind: 'github.workflow_dispatch',
                target: 'workflow deploy.yml',
                environments: ['production'],
                danger: true
            }
        ],
        hosts: ['cdn.acme.test'],
        runners: [{ action: 'deploy', roles: ['deployer'], users: ['${RUNNERS}'], groups: [] }],
        unconfirmed: [{ action: 'deploy', environment: 'production' }],
        hidingRules: [{ rule: 'quiet', hides: ['deploy'] }]
    },
    errors: [],
    warnings: [],
    ...change
})

const field = (label: string) =>
    container.querySelector(
        `[id="${[...container.querySelectorAll('label')].find((each) => each.textContent === label)?.htmlFor}"]`
    ) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
const source = () => container.querySelector('textarea[aria-label="The export"]') as HTMLTextAreaElement

async function choose(select: HTMLSelectElement, value: string) {
    await act(async () => {
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
}

describe('importing a project', () => {
    it('checks the export, takes values and a review, and opens the new project’s draft', async () => {
        server.importCheck = checked()
        server.renamedTo = 'shop'
        const router = await render('/import')

        await type(source(), JSON.stringify(envelope))
        await press('Check')
        expect(sent('POST', '/import/check')[0]?.body).toEqual({ envelope })
        expect(container.textContent).toContain('Template Web app 1.0.0: Ship a web app.')
        expect(container.textContent).toContain('Connection CONNECTION_GITHUB: GitHub')
        expect(container.textContent).toContain('Secret DEPLOY_TOKEN: Deploy hook token')
        expect(container.textContent).toContain(
            'Deploy (dangerous): github.workflow_dispatch, workflow deploy.yml in production. Who may press it: role deployer, ${RUNNERS}.'
        )
        expect(container.textContent).toContain(
            'deploy runs in protected production without asking to confirm.'
        )
        expect(container.textContent).toContain('Rule quiet can hide deploy.')
        expect(container.textContent).toContain('Hosts it calls: cdn.acme.test.')
        // The pattern is a hint, never run.
        expect(container.textContent).toContain('Expected to match ^\\w+/\\w+$.')

        // The project is named from the file until the person names it; defaults are filled in.
        const [name, slug] = [...container.querySelectorAll('form input:not([type])')] as HTMLInputElement[]
        expect(name?.value).toBe('Template')
        expect((field('REGION') as HTMLSelectElement).value).toBe('eu')
        await type(name as HTMLInputElement, 'Shop')
        await type(slug as HTMLInputElement, 'shop')
        await type(field('REPO') as HTMLInputElement, ' acme/shop\n')
        await type(field('RUNNERS') as HTMLTextAreaElement, 'a@acme.test\n\n b@acme.test ')
        await choose(field('REGION') as HTMLSelectElement, 'us')

        expect(button('Create the project with this draft')?.disabled).toBe(true)
        await act(async () =>
            (container.querySelector('form input[type="checkbox"]') as HTMLInputElement).click()
        )
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()

        expect(sent('POST', '/projects/import')[0]?.body).toEqual({
            envelope,
            project: { slug: 'shop', name: 'Shop' },
            bindings: {
                REPO: 'acme/shop',
                REGION: 'us',
                RUNNERS: ['a@acme.test', 'b@acme.test'],
                NOTE: null
            },
            reviewedRisks: true
        })
        expect(router.state.location.pathname).toBe('/projects/shop')
        expect(container.textContent).toContain(
            'Imported Shop as a draft. Publishing it reports the connections and secrets still to set. Review it, then publish it.'
        )
    })

    it('says what is wrong with text that is not JSON, without sending it', async () => {
        await render('/import')

        await type(source(), 'kind: grant.project')
        await press('Check')
        expect(alert()).toContain('The export is not JSON')
        expect(alert()).toContain('export the project or template as JSON')
        expect(sent('POST', '/import/check')).toEqual([])
    })

    it('lists the errors of an export that cannot be imported, and offers nothing to create', async () => {
        server.importCheck = checked({
            errors: [
                {
                    code: 'CFG-605',
                    severity: 'error',
                    path: 'document.actions[deploy].label',
                    pointer: [],
                    message: 'Not here'
                }
            ],
            risks: null
        })
        await render('/import')

        await type(source(), JSON.stringify(envelope))
        await press('Check')
        expect(container.textContent).toContain('This export cannot be imported as it is.')
        expect(container.textContent).toContain('document.actions[deploy].label')
        expect(container.querySelector('form')).toBeNull()
    })

    it('forgets a check once the text changes', async () => {
        server.importCheck = checked()
        await render('/import')

        await type(source(), JSON.stringify(envelope))
        await press('Check')
        expect(container.querySelector('form')).not.toBeNull()
        await type(source(), JSON.stringify({ ...envelope, kind: 'grant.project' }))
        expect(container.querySelector('form')).toBeNull()
    })

    it('shows what the server refused, at each path', async () => {
        server.importCheck = checked()
        server.importProblem = {
            status: 422,
            body: {
                code: 'import.unbound',
                detail: 'Give every placeholder that needs one a value that fits it.',
                errors: [
                    {
                        code: 'CFG-604',
                        severity: 'error',
                        path: 'placeholders.REPO',
                        pointer: [],
                        message: 'Placeholder `REPO` is not bound'
                    }
                ]
            }
        }
        await render('/import')

        await type(source(), JSON.stringify(envelope))
        await press('Check')
        await act(async () =>
            (container.querySelector('form input[type="checkbox"]') as HTMLInputElement).click()
        )
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()
        expect(alert()).toContain('Give every placeholder that needs one a value')
        expect(container.textContent).toContain('placeholders.REPO')
    })

    it('reads a file chosen instead of pasted text', async () => {
        await render('/import')
        const input = container.querySelector('input[type="file"]') as HTMLInputElement
        const file = new File([JSON.stringify(envelope)], 'export.json', { type: 'application/json' })

        Object.defineProperty(input, 'files', { value: [file] })
        await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })))
        await settle()
        expect(JSON.parse(source().value)).toEqual(envelope)
    })

    it('tells someone who cannot write configuration that importing needs it', async () => {
        server.permissions = ['project.create']
        await render('/import')

        expect(container.textContent).toContain('can create projects but not write their configuration')
        expect(source()).toBeNull()
    })

    it('points at the slug when the server refuses it', async () => {
        server.importCheck = checked()
        server.importProblem = {
            status: 422,
            body: {
                code: 'validation.failed',
                detail: 'The slug is lowercase letters, digits and dashes (such as web-app), and the name is 1 to 60 characters on one line.',
                errors: [
                    {
                        pointer: '/project/slug',
                        path: 'project.slug',
                        code: 'invalid_format',
                        message: 'Invalid string'
                    }
                ]
            }
        }
        await render('/import')

        await type(source(), JSON.stringify(envelope))
        await press('Check')
        await act(async () =>
            (container.querySelector('form input[type="checkbox"]') as HTMLInputElement).click()
        )
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()
        expect(alert()).toContain('The slug is lowercase letters')
        expect(container.textContent).toContain('project.slug')
    })
})
