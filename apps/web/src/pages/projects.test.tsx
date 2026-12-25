// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The Projects page: the list, and creating a project.

import { act } from 'react'
import { describe, expect, it } from 'vitest'
import {
    alert,
    button,
    container,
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

        expect([...container.querySelectorAll('li')].map((row) => row.textContent)).toEqual([
            'Web (web) · releases',
            'Old app (old) Archived · releases'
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

    it('tells a member who created a project who configures it, and stays on the list', async () => {
        server.permissions = ['project.create']
        const router = await render('/projects')

        const [name, slug] = [...container.querySelectorAll('input')] as HTMLInputElement[]
        await type(name as HTMLInputElement, 'Shop')
        await type(slug as HTMLInputElement, 'shop')
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()

        expect(router.state.location.pathname).toBe('/projects')
        expect(container.textContent).toContain(
            'Created Shop. An owner or admin of the organization configures it before it takes releases.'
        )
        expect(container.querySelector('a[href="/projects/shop"]')?.textContent).toBe('Shop')
    })

    it('forgets a project it created once the next one fails', async () => {
        server.permissions = ['project.create']
        await render('/projects')

        const [name, slug] = [...container.querySelectorAll('input')] as HTMLInputElement[]
        await type(name as HTMLInputElement, 'Shop')
        await type(slug as HTMLInputElement, 'shop')
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()
        expect(container.textContent).toContain('Created Shop.')

        server.createProblem = {
            status: 409,
            body: { code: 'project.slug_taken', detail: 'This organization already has a project shop.' }
        }
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()
        expect(alert()).toContain('already has a project shop')
        expect(container.textContent).not.toContain('Created Shop.')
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

    it('offers importing to whoever may create projects and write their configuration', async () => {
        await render('/projects')
        expect(container.querySelector('a[href="/import"]')?.textContent).toBe('Import a project')
    })

    it('does not offer importing to a member who may only create projects', async () => {
        server.permissions = ['project.create']
        await render('/projects')
        expect(container.querySelector('a[href="/import"]')).toBeNull()
    })
})
