// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// What every organization page checks first, shown on a page behind it.

import { describe, expect, it } from 'vitest'
import { container, render, scriptedPages, server } from './pages/project-pages.fixtures.tsx'

scriptedPages()

describe('OrgGate', () => {
    it.each([
        ['/projects/web/runs/7', { next: '/projects/web/runs/7' }],
        ['/projects/web/releases', {}],
        // What a run's link is for comes back with it, and nothing else of the query does.
        ['/projects/web/runs/7?intent=approve', { next: '/projects/web/runs/7?intent=approve' }],
        ['/projects/web/runs/7?token=abc&intent=reject', { next: '/projects/web/runs/7?intent=reject' }],
        ['/projects/web/runs/7?intent=delete&x=1', { next: '/projects/web/runs/7' }],
        ['/projects/web/releases?intent=approve', {}],
        // A card's links name their organization, which comes back too.
        [
            '/projects/web/runs/7?intent=approve&org=o-1',
            { next: '/projects/web/runs/7?intent=approve&org=o-1' }
        ],
        ['/projects/web/releases/rel-1?org=o-1', { next: '/projects/web/releases/rel-1?org=o-1' }],
        ['/projects/p-1/releases?org=o-1', { next: '/projects/p-1/releases?org=o-1' }],
        ['/projects/web/releases/rel-1', {}],
        ['/projects/web/releases/rel-1?org=%2F%2Fevil.example', {}]
    ])('sends someone signed out at %s to sign in, to come back where it may', async (path, search) => {
        server.me = 'ended'
        const router = await render(path)

        expect(router.state.location.pathname).toBe('/login')
        expect(router.state.location.search).toEqual(search)
    })

    it('tells someone in no organization to ask for an invitation', async () => {
        server.inOrganization = false
        await render('/gate')

        expect(container.textContent).toContain('You are not in an organization yet')
        expect(container.textContent).not.toContain('inside')
    })

    it('tells whoever lacks a page’s permission which one it needs', async () => {
        server.permissions = []
        await render('/gate')

        expect(container.textContent).toContain('it needs project.publish')
        expect(container.textContent).not.toContain('inside')
    })
})
