// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The Projects page: the list, and creating a project.

import { act } from 'react'
import { describe, expect, it } from 'vitest'
import {
    alert,
    button,
    container,
    press,
    queries,
    render,
    scriptedPages,
    sent,
    server,
    settle,
    type
} from './project-pages.fixtures.tsx'

scriptedPages()

describe('Projects', () => {
    it('lists the projects, and creates one that opens on its configuration', async () => {
        const router = await render('/projects')

        expect(container.querySelector('a[href="/projects/web"]')?.textContent).toBe('Web')

        const [name, slug] = [...container.querySelectorAll('input')] as HTMLInputElement[]
        await type(name as HTMLInputElement, 'Shop')
        await type(slug as HTMLInputElement, 'shop')
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()

        expect(sent('POST', '/api/v1/projects')[0]?.body).toEqual({ slug: 'shop', name: 'Shop' })
        expect(router.state.location.pathname).toBe('/projects/shop')
    })

    it('marks the archived ones, and only those', async () => {
        server.projects = [
            { id: 'p-1', slug: 'web', name: 'Web', archived: false },
            { id: 'p-2', slug: 'old', name: 'Old app', archived: true }
        ]
        await render('/projects')

        const parts = [...container.querySelectorAll('li')].map((row) =>
            [...row.querySelectorAll('a, code, .stamp')].map((each) => each.textContent)
        )
        expect(parts).toEqual([
            ['Web', 'web', 'releases'],
            ['Old app', 'old', 'Archived', 'releases']
        ])
    })

    it('tells someone who cannot create projects so, with no form', async () => {
        server.permissions = []
        await render('/projects')

        expect(container.querySelector('form')).toBeNull()
        expect(container.textContent).toContain('cannot create projects')
    })

    it('says why a project was not created', async () => {
        server.createProblem = {
            status: 409,
            body: {
                code: 'project.slug_taken',
                detail: 'This organization already has a project web. Choose another slug.'
            }
        }
        await render('/projects')
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()

        expect(alert()).toContain('already has a project web')
    })

    it('takes a member who created a project to it too: its creator is its admin', async () => {
        server.permissions = ['project.create']
        const router = await render('/projects')

        const [name, slug] = [...container.querySelectorAll('input')] as HTMLInputElement[]
        await type(name as HTMLInputElement, 'Shop')
        await type(slug as HTMLInputElement, 'shop')
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()

        expect(router.state.location.pathname).toBe('/projects/shop')
    })

    it('stops when another tab switches the organization, and creates nothing there', async () => {
        await render('/projects')
        const [name, slug] = [...container.querySelectorAll('input')] as HTMLInputElement[]
        await type(name as HTMLInputElement, 'Shop')
        await type(slug as HTMLInputElement, 'shop')

        server.working = 'o-2'
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()
        expect(server.projects.map((project) => project.slug)).toEqual(['web'])
        expect(container.textContent).toContain(
            'You now work in Beta, chosen in another tab, so this page for Acme'
        )
        // What was typed stays, and goes on once the organization is chosen again.
        expect(name?.value).toBe('Shop')
        expect(button('Create project')?.disabled).toBe(true)

        server.working = 'o-1'
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['me'] })
        })
        await settle()
        expect(button('Create project')?.disabled).toBe(false)
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()
        expect(server.projects.map((project) => project.slug)).toEqual(['web', 'shop'])
    })

    it('starts the form over where the address turns to another organization', async () => {
        const router = await render('/projects')
        const typed = () => [...container.querySelectorAll('input')].map(({ value }) => value)
        await type(container.querySelectorAll('input')[1] as HTMLInputElement, 'shop')
        expect(typed()).toContain('shop')
        server.working = 'o-2'

        await act(async () => queries.refetchQueries({ queryKey: ['me'] }))
        await settle()
        expect(typed()).toContain('shop')
        await act(async () => router.history.push('/projects?org=o-2'))
        await settle()

        expect(typed()).toHaveLength(2)
        expect(typed()).not.toContain('shop')
    })

    it('offers importing to whoever may create projects and write their configuration', async () => {
        await render('/projects')
        expect(container.querySelector('a[href="/import"]')?.textContent).toBe('Import a project')
    })

    it('does not offer importing to a member who may only create projects', async () => {
        server.permissions = ['project.create']
        await render('/projects')
        expect(container.querySelector('a[href="/import"]')).toBeNull()
        expect(container.textContent).toContain('needs the project.configure permission')
        expect(container.querySelector('form')).not.toBeNull()
        expect(sent('GET', '/api/v1/templates')).toEqual([])
    })

    it('offers templates with a name, a description and the connector they need', async () => {
        server.connectorKinds = [
            {
                kind: 'github',
                name: 'GitHub',
                version: '0.0.0',
                capabilities: ['scm', 'executor'],
                executorKinds: ['github.workflow_dispatch'],
                connection: null
            }
        ]
        server.templates = [
            {
                id: 'container-web-app',
                name: 'Container web app',
                version: '1.0.0',
                description: 'An image your CI builds.',
                tags: ['container'],
                icon: 'container',
                summary: 'Deploy to staging, then production.',
                requires: { connectors: ['github'], executorKinds: ['github.workflow_dispatch'] }
            },
            {
                id: 'manual-checklist',
                name: 'Manual release checklist',
                version: '1.0.0',
                description: 'A release done by hand.',
                tags: ['manual'],
                icon: 'list-checks',
                summary: 'Tick steps by hand.',
                requires: { connectors: [], executorKinds: ['manual.checklist'] }
            }
        ]
        await render('/projects')

        expect(sent('GET', '/api/v1/templates')).toHaveLength(1)
        expect(container.textContent).toContain('Container web app')
        expect(container.textContent).toContain('An image your CI builds.')
        expect(container.textContent).toContain('Needs a GitHub connection')
        expect(container.textContent).toContain('Needs no connection')
        expect(container.textContent).not.toContain('Version 1.0.0')
        expect(container.textContent).not.toContain('Deploy to staging, then production.')
        expect(container.textContent).not.toContain('github.workflow_dispatch')
        expect(container.querySelectorAll('a[href="/import?template=container-web-app"]')).toHaveLength(1)
        expect(container.querySelector('form')).not.toBeNull()
        expect(container.querySelector('a[href="/import"]')).not.toBeNull()
    })

    it('opens a template on the import page with its title, closed JSON and automatic check', async () => {
        server.connectorKinds = [
            {
                kind: 'github',
                name: 'GitHub',
                version: '0.0.0',
                capabilities: ['scm', 'executor'],
                executorKinds: ['github.workflow_dispatch'],
                connection: null
            }
        ]
        server.templates = [
            {
                id: 'container-web-app',
                name: 'Container web app',
                version: '1.0.0',
                description: 'An image your CI builds.',
                tags: ['container'],
                icon: 'container',
                summary: 'Deploy to staging, then production.',
                requires: { connectors: ['github'], executorKinds: ['github.workflow_dispatch'] }
            }
        ]
        server.templateExports['container-web-app'] = {
            kind: 'grant.template',
            exportVersion: 1,
            metadata: {
                id: 'container-web-app',
                name: 'Container web app',
                version: '1.0.0',
                description: 'An image your CI builds.',
                requires: { connectors: ['github'], executorKinds: ['github.workflow_dispatch'] }
            },
            docs: {
                summary: 'Deploy to staging, then production.',
                readme: '## What you get\n\n- **Deploy** to staging.'
            },
            placeholders: {},
            secrets: [],
            document: {}
        }
        server.importCheck = {
            kind: 'grant.template',
            metadata: {
                id: 'container-web-app',
                name: 'Container web app',
                version: '1.0.0',
                description: 'An image your CI builds.'
            },
            docs: {
                summary: 'Deploy to staging, then production.',
                readme: '## What you get\n\n- **Deploy** to staging.'
            },
            project: { slug: 'template', name: 'Template' },
            placeholders: [],
            secrets: [],
            risks: {
                executors: [],
                hosts: [],
                runners: [],
                unconfirmed: [],
                hidingRules: [],
                webhooks: [],
                remoteOptions: [],
                approvers: []
            },
            errors: [],
            warnings: []
        }
        const router = await render('/projects')

        const link = container.querySelector(
            'a[href="/import?template=container-web-app"]'
        ) as HTMLAnchorElement
        await act(async () => link.click())
        await settle()

        expect(router.state.location.pathname).toBe('/import')
        expect(container.querySelector('h1')?.textContent).toBe('New project from Container web app')
        const details = container.querySelector('details')
        expect(details?.querySelector('summary')?.textContent).toBe('The template, as JSON')
        expect(details?.open).toBe(false)
        expect(
            JSON.parse(
                (container.querySelector('textarea[aria-label="The export"]') as HTMLTextAreaElement).value
            )
        ).toEqual(server.templateExports['container-web-app'])
        expect(sent('POST', '/import/check')).toHaveLength(1)
        expect(container.querySelector('form')).not.toBeNull()
        const notes = container.querySelector('[aria-label="Template notes"]')
        expect(notes?.textContent).toContain('What you get')
        expect(notes?.textContent).not.toContain('## What you get')
        expect(notes?.querySelector('strong')?.textContent).toBe('Deploy')
    })

    it('says templates could not be read and tries again', async () => {
        server.templateListProblem = {
            status: 503,
            body: { code: 'unavailable', detail: 'Templates are unavailable.' }
        }
        await render('/projects')
        expect(alert()).toContain('Templates are unavailable.')

        server.templateListProblem = null
        server.templates = [
            {
                id: 'manual-checklist',
                name: 'Manual release checklist',
                version: '1.0.0',
                description: 'Tick steps by hand.',
                tags: ['manual'],
                icon: 'list-checks',
                summary: 'A checklist on the run page.',
                requires: { connectors: [], executorKinds: ['manual.checklist'] }
            }
        ]
        await press('Try again')
        expect(container.textContent).toContain('Manual release checklist')
    })
})
