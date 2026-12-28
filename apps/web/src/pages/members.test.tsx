// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The members page, with the real router and queries against a scripted server.

import { QueryClientProvider } from '@tanstack/react-query'
import {
    createMemoryHistory,
    createRootRoute,
    createRoute,
    createRouter,
    RouterProvider
} from '@tanstack/react-router'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MemberView } from '../api.ts'
import { createQueryClient } from '../query-client.ts'
import { Members } from './members.tsx'

const owner: MemberView = { id: 'm-1', userId: 'u-1', name: 'Alice', email: 'alice@acme.test', role: 'owner' }
const admin: MemberView = { id: 'm-2', userId: 'u-2', name: 'Bob', email: 'bob@acme.test', role: 'admin' }
const member: MemberView = {
    id: 'm-3',
    userId: 'u-3',
    name: 'Carol',
    email: 'carol@acme.test',
    role: 'member'
}

const server = {
    signedIn: true,
    userId: 'u-1',
    permissions: ['org.manage'] as string[],
    organizations: [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
    members: [owner, admin, member],
    membersError: null as { status: number; body: Record<string, unknown> } | null,
    membersHeld: null as Promise<Response> | null,
    requests: [] as Array<{ method: string; url: string; headers: Record<string, string> }>
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

function respond(url: string, init: RequestInit = {}): Response | Promise<Response> {
    const method = init.method ?? 'GET'
    const headers = Object.fromEntries(
        Object.entries((init.headers ?? {}) as Record<string, string>).map(([name, value]) => [
            name.toLowerCase(),
            value
        ])
    )

    server.requests.push({ method, url, headers })

    if (url === '/api/v1/meta') {
        return json(200, { version: 't', auth: { providers: [], passkey: true } })
    }
    if (url === '/api/v1/me') {
        return server.signedIn
            ? json(200, {
                  user: {
                      id: server.userId,
                      email: server.userId === 'u-1' ? 'alice@acme.test' : 'bob@acme.test',
                      name: server.userId === 'u-1' ? 'Alice' : 'Bob',
                      isInstanceAdmin: false
                  },
                  organizations: server.organizations,
                  activeOrganizationId: 'o-1',
                  workingOrganizationId: server.organizations.length ? 'o-1' : null,
                  permissions: server.permissions
              })
            : json(401, { code: 'auth.unauthenticated', detail: 'Sign in to continue.' })
    }
    if (url === '/api/v1/org/members') {
        const held = server.membersHeld

        if (held) {
            server.membersHeld = null
            return held
        }
        if (server.membersError) {
            const { status, body } = server.membersError

            return json(status, body)
        }
        return json(200, { items: server.members })
    }

    return json(404, { code: 'not_found', detail: `no ${url}` })
}

let container: HTMLDivElement
let root: Root
let queries: ReturnType<typeof createQueryClient>

async function settle() {
    for (let round = 0; round < 10; round += 1) {
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 5))
        })
    }
}

async function render(path = '/members') {
    const rootRoute = createRootRoute()
    const router = createRouter({
        routeTree: rootRoute.addChildren([
            createRoute({ getParentRoute: () => rootRoute, path: '/', component: () => 'home' }),
            createRoute({ getParentRoute: () => rootRoute, path: '/login', component: () => 'login' }),
            createRoute({ getParentRoute: () => rootRoute, path: '/members', component: Members })
        ]),
        history: createMemoryHistory({ initialEntries: [path] })
    })

    await act(async () => {
        root.render(
            <QueryClientProvider client={queries}>
                <RouterProvider router={router} />
            </QueryClientProvider>
        )
    })
    await settle()

    return router
}

const buttons = () => [...container.querySelectorAll('button')]

beforeEach(() => {
    Object.assign(server, {
        signedIn: true,
        userId: 'u-1',
        permissions: ['org.manage'],
        organizations: [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
        members: [owner, admin, member],
        membersError: null,
        membersHeld: null,
        requests: []
    })
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => respond(url, init))
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    queries = createQueryClient()
})

afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
})

describe('the members page', () => {
    it('lists the members, earliest first, with their names, addresses and roles in words', async () => {
        server.members = [
            owner,
            admin,
            member,
            {
                ...member,
                id: 'm-4',
                userId: 'u-4',
                name: 'Dana',
                email: 'dana@acme.test',
                role: 'owner, custom'
            },
            {
                ...member,
                id: 'm-5',
                userId: 'u-5',
                name: 'Eve',
                email: 'eve@acme.test',
                role: 'constructor, toString, __proto__, owner'
            }
        ]
        await render()

        const rows = [...container.querySelectorAll('tbody tr')].map((row) => row.textContent)
        expect(rows).toEqual([
            'Alicealice@acme.testOwner',
            'Bobbob@acme.testAdmin',
            'Carolcarol@acme.testMember',
            'Danadana@acme.testOwner, custom',
            'Eveeve@acme.testconstructor, toString, __proto__, Owner'
        ])
        expect(
            server.requests.find((request) => request.url === '/api/v1/org/members')?.headers
        ).toMatchObject({ 'x-grant-organization': 'o-1', 'x-grant-viewer': 'u-1' })
    })

    it('shows loading, empty and error states, and tries again', async () => {
        let release = (_response: Response) => {}
        server.membersHeld = new Promise<Response>((resolve) => {
            release = resolve
        })
        await render()

        expect(container.textContent).toContain('Loading members…')
        await act(async () => release(json(200, { items: [] })))
        await settle()
        expect(container.textContent).toContain('No members yet.')

        server.membersError = {
            status: 404,
            body: { code: 'not_found', detail: 'The member list is unavailable.' }
        }
        await act(async () => root.unmount())
        root = createRoot(container)
        queries = createQueryClient()
        await render()
        expect(container.querySelector('[role="alert"]')?.textContent).toContain(
            'The member list is unavailable.'
        )

        server.membersError = null
        server.members = [owner]
        await act(async () => buttons()[0]?.click())
        await settle()
        expect(container.textContent).toContain('Alice')
    })

    it('tells someone without org.manage whom to ask, without reading any member', async () => {
        server.permissions = ['project.create']
        await render()

        expect(container.textContent).toContain(
            'Only owners and admins of the organization can see its members. Ask one of them.'
        )
        expect(container.textContent).not.toContain('invitation')
        expect(container.querySelector('table')).toBeNull()
        expect(server.requests.filter((request) => request.url.startsWith('/api/v1/org/'))).toEqual([])
    })

    it('sends someone signed out to sign in, and someone in no organization to ask for an invitation', async () => {
        server.signedIn = false
        const router = await render()
        expect(router.state.location.pathname).toBe('/login')

        await act(async () => root.unmount())
        server.signedIn = true
        server.organizations = []
        root = createRoot(container)
        queries = createQueryClient()
        await render()
        expect(container.textContent).toContain('You are not in an organization yet')
    })

    it('hides the list when someone else signs in, even if their list was cached', async () => {
        await render()
        expect(container.querySelector('table')).not.toBeNull()

        queries.setQueryData(['members', 'o-1', 'u-2'], {
            items: [{ ...admin, id: 'm-20', userId: 'u-2', name: 'Bob New' }]
        })
        server.userId = 'u-2'
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()

        expect(container.textContent).toContain('signed in since this page opened for alice@acme.test')
        expect(container.querySelector('table')?.closest('[hidden]')).not.toBeNull()
    })

    it('stops showing members when the role no longer allows this page', async () => {
        await render()
        expect(container.querySelector('table')?.closest('[hidden]')).toBeNull()

        server.permissions = ['project.create']
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()

        expect(container.textContent).toContain('no longer allows this page')
        expect(container.querySelector('table')?.closest('[hidden]')).not.toBeNull()
    })

    it('does not show another viewer’s cached members before their own are read', async () => {
        await render()
        expect(container.textContent).toContain('Alice')
        await act(async () => root.unmount())

        server.userId = 'u-2'
        server.members = [{ ...admin, id: 'm-20', userId: 'u-2', name: 'Bob New' }]
        let release = (_response: Response) => {}
        server.membersHeld = new Promise<Response>((resolve) => {
            release = resolve
        })
        root = createRoot(container)
        await act(async () => {
            queries.removeQueries({ queryKey: ['me'] })
        })
        await render()

        expect(container.textContent).not.toContain('alice@acme.test')
        expect(container.textContent).toContain('Loading members…')
        await act(async () => {
            release(json(200, { items: server.members }))
        })
        await settle()
        expect(container.textContent).toContain('Bob New')
    })
})
