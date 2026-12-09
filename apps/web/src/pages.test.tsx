// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The sign-in pages, rendered with the real router and queries against a scripted server.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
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
import { Home } from './home.tsx'
import { Login } from './pages/login.tsx'

vi.mock('./passkey.ts', () => ({
    signInWithPasskey: vi.fn(async () => {
        server.signedIn = true
    }),
    registerPasskey: vi.fn(),
    passkeyName: () => 'Test'
}))

const server = { signedIn: false, signOut: 200 }

const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function respond(url: string): Response {
    if (url === '/api/v1/meta') {
        return json(200, {
            version: 't',
            edition: 'node',
            setupRequired: false,
            auth: { providers: [], passkey: true }
        })
    }

    if (url === '/api/v1/me') {
        return server.signedIn
            ? json(200, { user: { email: 'owner@acme.test' }, organizations: [], activeOrganizationId: null })
            : json(401, { code: 'auth.unauthenticated', detail: 'Sign in to continue.' })
    }

    if (url === '/api/auth/sign-out') {
        return server.signOut === 200
            ? json(200, {})
            : json(429, { code: 'rate_limited', detail: 'Too many requests.' })
    }

    return json(404, {})
}

let container: HTMLDivElement
let root: Root

async function render(path: string) {
    const rootRoute = createRootRoute()
    const router = createRouter({
        routeTree: rootRoute.addChildren([
            createRoute({ getParentRoute: () => rootRoute, path: '/', component: Home }),
            createRoute({ getParentRoute: () => rootRoute, path: '/login', component: Login })
        ]),
        history: createMemoryHistory({ initialEntries: [path] })
    })
    const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    await act(async () => {
        root.render(
            <QueryClientProvider client={queries}>
                <RouterProvider router={router} />
            </QueryClientProvider>
        )
    })

    return router
}

/** Lets queries, navigation and effects settle. */
async function settle() {
    for (let round = 0; round < 10; round += 1) {
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 5))
        })
    }
}

const button = (label: string) =>
    [...container.querySelectorAll('button')].find(
        (element) => element.textContent === label
    ) as HTMLButtonElement

beforeEach(() => {
    server.signedIn = false
    server.signOut = 200
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => respond(url))
    )
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
})

afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
})

describe('signing in with a passkey', () => {
    it('lands on the home page, not back on sign-in', async () => {
        const router = await render('/')

        await settle()
        expect(router.state.location.pathname).toBe('/login')

        await act(async () => button('Sign in with a passkey').click())
        await settle()

        expect(router.state.location.pathname).toBe('/')
        expect(container.textContent).toContain('Signed in as owner@acme.test')
    })
})

describe('signing out', () => {
    it('says why when the server refuses', async () => {
        server.signedIn = true
        await render('/')
        await settle()

        server.signOut = 429
        await act(async () => button('Sign out').click())
        await settle()

        expect(container.querySelector('[role="alert"]')?.textContent).toContain('Too many requests.')
    })
})
