// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The frame around the pages: what its menu offers, where it stands, and what it leaves alone.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
    createMemoryHistory,
    createRootRoute,
    createRoute,
    createRouter,
    RouterProvider
} from '@tanstack/react-router'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OrgGate } from './org-gate.tsx'
import { Frame, NotFound } from './shell.tsx'
import { Page } from './ui.tsx'

const server = {
    signedIn: true,
    organizations: ['Acme'],
    working: 'Acme' as string | null,
    permissions: ['token.manage'],
    passkey: true
}

const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function respond(url: string): Response {
    if (url === '/api/v1/meta') return json(200, { auth: { passkey: server.passkey, providers: [] } })

    if (url === '/api/v1/me') {
        return server.signedIn
            ? json(200, {
                  user: { id: 'u-1', email: 'alice@acme.test', name: 'Alice Moreau' },
                  organizations: server.organizations.map((name) => ({ id: name, name, slug: name })),
                  workingOrganizationId: server.working,
                  permissions: server.permissions
              })
            : json(401, { code: 'auth.unauthenticated', detail: 'Sign in to continue.' })
    }

    return json(404, {})
}

let mounted = 0

/** A page that keeps what was typed for as long as it is not mounted anew. */
function Gated() {
    useState(() => {
        mounted += 1
    })

    return <OrgGate title="Projects">{() => <input aria-label="Draft" />}</OrgGate>
}

const PATHS = [
    '/',
    '/login',
    '/setup',
    '/l/$token',
    '/connections',
    '/tokens',
    '/account/passkeys',
    '/projects/$project',
    '/projects/$project/export',
    '/projects/$project/releases',
    '/projects/$project/releases/$releaseId'
]

let container: HTMLDivElement
let queries: QueryClient
let root: Root

async function settle() {
    for (let round = 0; round < 5; round += 1) {
        await act(() => new Promise((resolve) => setTimeout(resolve, 5)))
    }
}

async function render(path: string) {
    const rootRoute = createRootRoute({ component: Frame, notFoundComponent: NotFound })
    const router = createRouter({
        routeTree: rootRoute.addChildren([
            createRoute({ getParentRoute: () => rootRoute, path: '/projects', component: Gated }),
            ...PATHS.map((each) =>
                createRoute({
                    getParentRoute: () => rootRoute,
                    path: each,
                    component: () => <Page title="A page">{each}</Page>
                })
            )
        ]),
        history: createMemoryHistory({ initialEntries: [path] })
    })

    await act(async () =>
        root.render(
            <QueryClientProvider client={queries}>
                <RouterProvider router={router} />
            </QueryClientProvider>
        )
    )
    await settle()

    return router
}

async function click(element: Element | null | undefined) {
    await act(async () => (element as HTMLElement).click())
    await settle()
}

const one = <T extends Element = HTMLElement>(selector: string) => container.querySelector<T>(selector) as T
const texts = (selector: string) => [...container.querySelectorAll(selector)].map((each) => each.textContent)
const menu = () => texts('.side nav[aria-label="Main"] a')
const crumbs = () => texts('nav[aria-label="Breadcrumb"] li')

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('fetch', async (url: string) => respond(url))
    Object.assign(server, { signedIn: true, passkey: true, working: 'Acme' })
    Object.assign(server, { organizations: ['Acme'], permissions: ['token.manage'] })
    mounted = 0
    queries = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
})

afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
})

describe('the frame', () => {
    it('stands around the page of a member, with one main and named navigation', async () => {
        await render('/connections')

        expect(one('.side .brand').textContent).toBe('Acme, organization')
        expect(one('.side .brand').getAttribute('href')).toBe('/')
        expect(menu()).toEqual(['Projects', 'Connections', 'API tokens', 'Passkeys'])
        expect(texts('.side [aria-current="page"]')).toEqual(['Connections'])
        expect(container.querySelectorAll('main')).toHaveLength(1)
        expect(container.querySelector('nav[aria-label="Project"]')).toBeNull()
        expect(crumbs()).toEqual(['Acme', 'Connections'])
    })

    it('offers only what the person may open', async () => {
        Object.assign(server, { permissions: [], passkey: false })
        await render('/connections')

        expect(menu()).toEqual(['Projects', 'Connections'])
    })

    it('offers only the account where no organization is chosen', async () => {
        Object.assign(server, { organizations: ['Acme', 'Globex'], working: null })
        await render('/account/passkeys')

        expect(one('.side .brand').textContent).toBe('Choose an organization')
        expect(menu()).toEqual(['Passkeys'])
    })

    it('adds the pages of a project, and says where a release is', async () => {
        queries.setQueryData(['projects', 'Acme'], [{ id: 'p-1', slug: 'web', name: 'Web shop' }])
        await render('/projects/web/releases/rel-1')

        const links = [...container.querySelectorAll('.side nav[aria-label="Project"] a')]
        expect(links.map((each) => [each.textContent, each.getAttribute('href')])).toEqual([
            ['Web shop, all projects', '/projects'],
            ['Releases', '/projects/web/releases'],
            ['Configuration', '/projects/web'],
            ['Export', '/projects/web/export']
        ])
        expect(texts('.side [aria-current="page"]')).toEqual(['Releases'])
        expect(crumbs()).toEqual(['Acme', 'Projects', 'Web shop', 'Releases', 'Release'])
        expect(texts('.crumbs [aria-current="page"]')).toEqual(['Release'])
    })

    it('calls one crumb the current page', async () => {
        await render('/projects/web/releases')

        expect(texts('.crumbs [aria-current="page"]')).toEqual(['Releases'])
        expect(texts('.crumbs a')).toEqual(['Acme', 'Projects'])
    })

    it('keeps every crumb its own where names repeat', async () => {
        queries.setQueryData(['projects', 'Acme'], [{ id: 'p-1', slug: 'web', name: 'Releases' }])
        const router = await render('/projects/web/releases/rel-1')

        expect(crumbs()).toEqual(['Acme', 'Projects', 'Releases', 'Releases', 'Release'])
        await act(() => router.navigate({ to: '/connections' }))
        await settle()

        expect(crumbs()).toEqual(['Acme', 'Connections'])
        expect(one('.crumbs li').title).toBe('Acme')
    })

    it('has a name for the way home before it knows the organization', async () => {
        vi.stubGlobal('fetch', () => new Promise(() => {}))
        await render('/connections')

        expect(one('.side .brand').textContent).toBe('Home')
        expect(one('.side .brand').title).toBe('Home')
    })

    it.each(['/nowhere', '/projects/web/nowhere'])('says that %s does not exist', async (path) => {
        await render(path)

        expect(container.querySelectorAll('main')).toHaveLength(1)
        expect(one('h1').textContent).toBe('This address does not exist')
        expect(one('main a').getAttribute('href')).toBe('/')
        expect(texts('.crumbs [aria-current="page"]')).toEqual(['Not found'])
    })

    it.each(['/login', '/setup', '/l/abc.def'])('leaves %s on its own', async (path) => {
        await render(path)

        expect(container.querySelector('.side, header, .skip')).toBeNull()
        expect(container.querySelector('main')).not.toBeNull()
    })

    it.each([
        ['who is signed out', { signedIn: false }],
        ['in no organization', { organizations: [], working: null }]
    ])('is not drawn around the page of someone %s', async (_case, state) => {
        Object.assign(server, state)
        await render('/connections')

        expect(container.querySelector('.side, header')).toBeNull()
    })

    it('moves to the content by its first link', async () => {
        await render('/connections')

        expect(one('a').textContent).toBe('Skip to content')
        await click(one('.skip'))

        expect(document.activeElement).toBe(one('main'))
    })

    it('keeps the page, and names its organization, when another tab switches', async () => {
        server.organizations = ['Acme', 'Globex']
        await render('/projects')
        one<HTMLInputElement>('[aria-label="Draft"]').value = 'kept'

        server.working = 'Globex'
        await act(() => queries.invalidateQueries({ queryKey: ['me'] }))
        await settle()

        expect(one('.side .brand').textContent).toBe('Globex, organization')
        expect(crumbs()).toEqual(['Acme', 'Projects'])
        expect(one<HTMLInputElement>('[aria-label="Draft"]').value).toBe('kept')
        expect(mounted).toBe(1)
    })
})
