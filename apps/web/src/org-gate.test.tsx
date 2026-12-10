// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// What every organization page checks first, shown on a page behind it.

import { describe, expect, it } from 'vitest'
import { container, render, scriptedPages, server } from './pages/project-pages.fixtures.tsx'

scriptedPages()

describe('OrgGate', () => {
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
