// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// A project's Access page: who holds roles, and what the server and the reader's roles allow.

import { onlineManager } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ProjectAccessView } from '../api.ts'
import { chooseLocale } from '../i18n.ts'
import { PROJECT_ACCESS } from '../project-access.ts'
import { container, render, scriptedPages, server } from './project-pages.fixtures.tsx'

scriptedPages()

beforeEach(async () => {
    await chooseLocale('en', false)
})

afterEach(async () => {
    onlineManager.setOnline(true)
    await chooseLocale('en', false)
})

const people: Record<string, { name: string; email: string }> = {
    'u-owner': { name: 'Alice Moreau', email: 'alice@acme.test' },
    'u-kim': { name: 'Kim Duarte', email: 'kim@acme.test' },
    'u-naree': { name: 'Naree Suksan', email: 'naree@acme.test' }
}
const managed = () => {
    server.permissions = ['project.create']
    server.projectPermissions = ['project.access.manage']
}
const person = (
    userId: string,
    roles: ProjectAccessView['roles'],
    more: Partial<ProjectAccessView> = {}
): ProjectAccessView => ({
    userId,
    name: people[userId]?.name ?? null,
    email: people[userId]?.email ?? null,
    roles,
    expiresAt: null,
    grantedBy: 'u-owner',
    grantedByName: 'Alice Moreau',
    grantedAt: '2026-12-10T10:00:00.000Z',
    ...more
})
const text = () => container.textContent ?? ''
const button = (label: string) =>
    [...container.querySelectorAll('button')].find((each) => each.textContent === label)

describe('the access page', () => {
    it('says who holds which roles, until what time, and who gave them, without a member list', async () => {
        managed()
        server.members = []
        server.projectAccess = [
            person('u-kim', ['approver'], {
                expiresAt: '2027-01-05T10:00:00.000Z',
                grantedBy: 'u-owner'
            })
        ]

        await render('/projects/web/access')

        expect(container.querySelector('h1')?.textContent).toBe('Access')
        expect(text()).toContain('Owners and admins of the organization can do everything')
        expect(text()).toContain('Changes here apply at once.')
        expect(text()).toContain('Kim Duarte')
        expect(text()).toContain('kim@acme.test')
        expect(text()).toContain('Approver')
        expect(text()).toContain('Alice Moreau')
        const until = container.querySelectorAll('tbody tr')[0]?.querySelectorAll('td')[1]?.textContent ?? ''
        expect(until).toMatch(/\d{1,2}:\d{2}/)
        expect(server.requests.some(({ url }) => url === '/api/v1/org/members')).toBe(false)
    })

    it('says when no one holds a role', async () => {
        managed()
        server.projectAccess = []

        await render('/projects/web/access')

        expect(text()).toContain('No one holds a project role here yet.')
    })

    it('explains what the reader may not do', async () => {
        server.permissions = []
        server.projectPermissions = []

        await render('/projects/web/access')

        expect(container.querySelector('h1')?.textContent).toBe('Access')
        expect(text()).toContain('Only project admins of this project and the organization')
    })

    it('says it is reading what the reader may do', async () => {
        server.holdAccessGet = new Promise(() => {})
        await render('/projects/web/access')

        expect(text()).toContain('Reading what you may do here…')
    })

    it('says a failed permission read and offers to read again', async () => {
        server.accessProblem = {
            status: 503,
            body: { code: 'unavailable', detail: 'Roles are down.' },
            times: 99
        }

        await render('/projects/web/access')

        expect(text()).toContain('Roles are down.')
        expect(button('Read again')).toBeDefined()
    })

    it('says a failed read and offers to read again', async () => {
        managed()
        server.projectAccessProblem = {
            status: 503,
            body: { code: 'unavailable', detail: 'Access is down.' },
            times: 99
        }

        await render('/projects/web/access')

        expect(text()).toContain('Access is down.')
        expect(button('Read again')).toBeDefined()
    })

    it('says the browser is offline while the list waits', async () => {
        managed()
        onlineManager.setOnline(false)
        await render('/projects/web/access')

        expect(text()).toContain('This browser is offline.')
    })

    it('draws one main and puts the heading in it', async () => {
        managed()
        server.projectAccess = [person('u-kim', ['viewer'])]

        await render('/projects/web/access')

        expect(container.querySelectorAll('main')).toHaveLength(1)
        expect(container.querySelector('main h1.title')?.textContent).toBe('Access')
    })

    it('names someone gone by the phrase and their id, and a gone grantor the same way', async () => {
        managed()
        server.projectAccess = [
            person('u-gone', ['viewer'], {
                name: null,
                email: null,
                grantedBy: 'u-grantor-gone',
                grantedByName: null
            })
        ]

        await render('/projects/web/access')

        expect(text()).toContain('someone who is no longer here')
        expect(container.querySelector('code')?.textContent).toBeTruthy()
        const row = container.querySelector('tbody tr')
        expect(row?.querySelector('th code')?.textContent).toBe('u-gone')
        expect([...(row?.querySelectorAll('td') ?? [])].map((cell) => cell.textContent).join(' ')).toContain(
            'u-grantor-gone'
        )
    })

    it('says the server’s reason for a permission refusal that is not about the role', async () => {
        server.accessProblem = {
            status: 409,
            body: {
                code: 'auth.organization_changed',
                detail: 'This session no longer works in the organization the request was made for.'
            },
            times: 99
        }

        await render('/projects/web/access')

        expect(text()).toContain('This session no longer works in the organization the request was made for.')
        expect(text()).not.toContain('Only project admins of this project')
    })

    it('says the access offline message while the roles are being read for the first time', async () => {
        onlineManager.setOnline(false)
        await render('/projects/web/access', false, (client) => {
            client.setQueryData(['me'], {
                user: {
                    id: 'u-owner',
                    email: 'alice@acme.test',
                    name: 'Alice Moreau',
                    isInstanceAdmin: false
                },
                organizations: [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
                activeOrganizationId: 'o-1',
                workingOrganizationId: 'o-1',
                permissions: ['project.create']
            })
        })

        expect(text()).toContain('This browser is offline. Who holds roles is read once it is back online.')
    })

    it('says the access offline message while the list is read', async () => {
        onlineManager.setOnline(false)
        await render('/projects/web/access', false, (client) => {
            client.setQueryData(['me'], {
                user: {
                    id: 'u-owner',
                    email: 'alice@acme.test',
                    name: 'Alice Moreau',
                    isInstanceAdmin: false
                },
                organizations: [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
                activeOrganizationId: 'o-1',
                workingOrganizationId: 'o-1',
                permissions: ['project.create']
            })
            client.setQueryData([PROJECT_ACCESS, 'o-1', 'u-owner', 'web'], {
                permissions: ['project.access.manage']
            })
        })

        expect(text()).toContain('This browser is offline. Who holds roles is read once it is back online.')
    })

    it('joins three roles in Thai as the Audit page does, with the role names still English', async () => {
        await chooseLocale('th', false)
        managed()
        server.projectAccess = [
            person('u-kim', ['builder', 'deployer', 'approver'], { grantedBy: null, grantedByName: null })
        ]

        await render('/projects/web/access')

        expect(container.querySelector('h1')?.textContent).toBe('สิทธิ์เข้าถึง')
        expect(text()).toContain('Builder Deployer และ Approver')
        expect(text()).not.toContain('Builder และ')
    })
})
