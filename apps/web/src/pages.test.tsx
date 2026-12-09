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
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Home } from './home.tsx'
import { Login } from './pages/login.tsx'
import { Setup } from './pages/setup.tsx'
import { Tokens } from './pages/tokens.tsx'

vi.mock('./passkey.ts', () => ({
    signInWithPasskey: vi.fn(async () => {
        server.signedIn = true
    }),
    registerPasskey: vi.fn(),
    passkeyName: () => 'Test'
}))

const server = {
    signedIn: false,
    signOut: 200,
    setupRequired: false,
    metaStatus: 200,
    finished: 0,
    signIns: [] as unknown[],
    created: [] as unknown[],
    projects: [{ id: 'p-1', slug: 'web', name: 'Web' }],
    tokens: [] as Array<Record<string, unknown>>,
    createStatus: 201,
    organizations: [] as Array<{ id: string; name: string; slug: string }>,
    active: null as string | null
}

const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function respond(url: string, init?: RequestInit): Response {
    if (url === '/api/v1/meta') {
        return server.metaStatus === 200
            ? json(200, {
                  version: 't',
                  edition: 'node',
                  setupRequired: server.setupRequired,
                  auth: { providers: [{ id: 'oidc', name: 'Acme SSO' }], passkey: !server.setupRequired }
              })
            : json(server.metaStatus, { detail: 'The server is restarting.' })
    }

    if (url === '/api/v1/setup' && init?.method === 'POST') {
        server.finished += 1
        server.setupRequired = false
        // The dashboard reloads its settings next, and that fails this time.
        server.metaStatus = 503
        return json(201, { organization: { id: 'org-1' } })
    }

    if (url === '/api/v1/setup') {
        return json(200, { expiresAt: '2026-12-10T10:00:00.000Z' })
    }

    if (url === '/api/auth/sign-in/social') {
        server.signIns.push(JSON.parse(String(init?.body)))
        return json(200, { url: 'https://idp.test/authorize' })
    }

    if (url === '/api/v1/me') {
        return server.signedIn
            ? json(200, {
                  user: { email: 'owner@acme.test' },
                  organizations: server.organizations,
                  activeOrganizationId: server.active
              })
            : json(401, { code: 'auth.unauthenticated', detail: 'Sign in to continue.' })
    }

    if (url === '/api/auth/sign-out') {
        return server.signOut === 200
            ? json(200, {})
            : json(429, { code: 'rate_limited', detail: 'Too many requests.' })
    }

    if (url === '/api/v1/projects') {
        return json(200, { items: server.projects })
    }

    if (url.startsWith('/api/v1/tokens?project=')) {
        // Two to a page, so the list has more than one.
        const cursor = Number(new URL(url, 'https://grant.test').searchParams.get('cursor') ?? 0)

        return json(200, {
            items: server.tokens.slice(cursor, cursor + 2),
            nextCursor: cursor + 2 < server.tokens.length ? String(cursor + 2) : null
        })
    }

    if (url === '/api/v1/me/active-org' && init?.method === 'POST') {
        server.active = (JSON.parse(String(init.body)) as { organizationId: string }).organizationId
        return json(200, { activeOrganizationId: server.active })
    }

    if (url === '/api/v1/tokens' && init?.method === 'POST') {
        if (server.createStatus !== 201) {
            return json(server.createStatus, {
                code: 'auth.forbidden',
                detail: 'Only owners and admins of the organization can manage API tokens.'
            })
        }

        const body = JSON.parse(String(init.body)) as { name: string; scopes: string[] }
        const apiToken = {
            id: `t-${server.tokens.length + 1}`,
            kind: 'ci',
            projectId: 'p-1',
            name: body.name,
            display: 'grant_ci_AbCd…wXyZ',
            scopes: body.scopes,
            expiresAt: '2027-03-09T10:00:00.000Z',
            lastUsedAt: null,
            lastUsedIp: null,
            revokedAt: null,
            createdAt: '2026-12-09T10:00:00.000Z'
        }

        server.tokens = [apiToken, ...server.tokens]
        server.created.push(body)
        return json(201, { token: `grant_ci_${'Q'.repeat(49)}`, apiToken })
    }

    const revoke = /^\/api\/v1\/tokens\/(.+)$/.exec(url)

    if (revoke && init?.method === 'DELETE') {
        server.tokens = server.tokens.map((token) =>
            token.id === revoke[1] ? { ...token, revokedAt: '2026-12-09T11:00:00.000Z' } : token
        )
        return new Response(null, { status: 204 })
    }

    return json(404, {})
}

let container: HTMLDivElement
let queries: QueryClient
let root: Root

async function render(path: string) {
    const rootRoute = createRootRoute()
    const router = createRouter({
        routeTree: rootRoute.addChildren([
            createRoute({ getParentRoute: () => rootRoute, path: '/', component: Home }),
            createRoute({ getParentRoute: () => rootRoute, path: '/login', component: Login }),
            createRoute({ getParentRoute: () => rootRoute, path: '/setup', component: Setup }),
            createRoute({ getParentRoute: () => rootRoute, path: '/tokens', component: Tokens })
        ]),
        history: createMemoryHistory({ initialEntries: [path] })
    })
    queries = new QueryClient({ defaultOptions: { queries: { retry: false } } })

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
    Object.assign(server, {
        signedIn: false,
        signOut: 200,
        setupRequired: false,
        metaStatus: 200,
        finished: 0,
        signIns: [],
        created: [],
        projects: [{ id: 'p-1', slug: 'web', name: 'Web' }],
        tokens: [],
        createStatus: 201,
        organizations: [],
        active: null
    })
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => respond(url, init))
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

describe('setting up', () => {
    beforeEach(() => {
        server.setupRequired = true
        window.sessionStorage.setItem('grant.setupToken', 'grant_setup_x')
    })

    afterEach(() => {
        window.sessionStorage.clear()
        window.history.replaceState(null, '', '/')
    })

    it('shows why the provider refused, back on the setup page', async () => {
        window.history.replaceState(null, '', '/setup?error=AUTH_EMAIL_UNVERIFIED')
        await render('/setup?error=AUTH_EMAIL_UNVERIFIED')
        await settle()

        expect(container.textContent).toContain('Continue with Acme SSO')
        expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/has not verified your email/)
    })

    it('asks the provider to come back to setup, whether sign-in works or not', async () => {
        const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {})

        await render('/setup')
        await settle()
        await act(async () => button('Continue with Acme SSO').click())
        await settle()

        expect(server.signIns).toEqual([
            { provider: 'oidc', callbackURL: '/setup', errorCallbackURL: '/setup' }
        ])
        expect(assign).toHaveBeenCalledWith('https://idp.test/authorize')
        assign.mockRestore()
    })

    it('moves on once setup is done, even when reloading settings then fails', async () => {
        server.signedIn = true
        const router = await render('/setup')

        await settle()
        const [name, slug] = container.querySelectorAll('input')
        const type = (input: HTMLInputElement | undefined, value: string) => {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set

            setter?.call(input, value)
            input?.dispatchEvent(new Event('input', { bubbles: true }))
        }

        await act(async () => {
            type(name, 'Acme')
            type(slug, 'acme')
        })
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()

        expect(server.finished).toBe(1)
        expect(router.state.location.pathname).toBe('/')
        expect(window.sessionStorage.getItem('grant.setupToken')).toBeNull()
        expect(container.textContent).not.toContain('Finish setup')
    })
})

describe('API tokens', () => {
    const type = (input: Element | null, value: string) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set

        setter?.call(input, value)
        input?.dispatchEvent(new Event('input', { bubbles: true }))
    }

    async function createToken(name: string) {
        await act(async () => type(container.querySelector('input[placeholder="release pipeline"]'), name))
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()
    }

    it('creates a token, shows it once, and lists it without it', async () => {
        await render('/tokens')
        await settle()
        await act(async () => (container.querySelector('input[type="checkbox"]') as HTMLInputElement).click())
        await createToken('release pipeline')

        expect(server.created).toEqual([
            {
                project: 'p-1',
                name: 'release pipeline',
                scopes: ['release.create', 'action.run'],
                expiresInDays: 90
            }
        ])
        expect(container.querySelector('[role="status"]')?.textContent).toContain(
            `grant_ci_${'Q'.repeat(49)}`
        )
        expect(container.textContent).toContain('grant_ci_AbCd…wXyZ')

        await act(async () => button('Done').click())
        expect(container.textContent).not.toContain(`grant_ci_${'Q'.repeat(49)}`)
    })

    it('says why the server refused', async () => {
        server.createStatus = 403
        await render('/tokens')
        await settle()
        await createToken('ci')

        expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/Only owners and admins/)
        expect(container.querySelector('[role="status"]')).toBeNull()
    })

    it('revokes a token after asking', async () => {
        server.tokens = [
            {
                id: 't-9',
                kind: 'ci',
                projectId: 'p-1',
                name: 'old pipeline',
                display: 'grant_ci_Old0…0000',
                scopes: ['release.create'],
                expiresAt: '2027-03-09T10:00:00.000Z',
                lastUsedAt: null,
                lastUsedIp: null,
                revokedAt: null,
                createdAt: '2026-12-01T10:00:00.000Z'
            }
        ]
        const confirm = vi.fn()
        const original = Object.getOwnPropertyDescriptor(window, 'confirm')

        Object.defineProperty(window, 'confirm', { value: confirm, configurable: true })
        onTestFinished(() => {
            if (original) {
                Object.defineProperty(window, 'confirm', original)
            } else {
                Reflect.deleteProperty(window, 'confirm')
            }
        })

        await render('/tokens')
        await settle()

        confirm.mockReturnValueOnce(false)
        await act(async () => button('Revoke old pipeline').click())
        await settle()
        expect(server.tokens[0]?.revokedAt).toBeNull()

        confirm.mockReturnValueOnce(true)
        await act(async () => button('Revoke old pipeline').click())
        await settle()
        expect(container.textContent).toMatch(/revoked/)
        expect(button('Revoke old pipeline')).toBeUndefined()
    })

    it('explains that a token needs a project', async () => {
        server.projects = []
        await render('/tokens')
        await settle()

        expect(container.textContent).toMatch(/no project yet/)
    })
})

describe('API tokens, more', () => {
    const token = (index: number) => ({
        id: `t-${index}`,
        kind: 'ci',
        projectId: 'p-1',
        name: `pipeline ${index}`,
        display: `grant_ci_${index}…`,
        scopes: ['release.create'],
        expiresAt: '2027-03-09T10:00:00.000Z',
        lastUsedAt: null,
        lastUsedIp: null,
        revokedAt: null,
        createdAt: '2026-12-01T10:00:00.000Z'
    })

    it('shows older tokens a page at a time', async () => {
        server.tokens = [1, 2, 3].map(token)
        await render('/tokens')
        await settle()

        expect(container.textContent).toContain('pipeline 2')
        expect(container.textContent).not.toContain('pipeline 3')
        await act(async () => button('Show older tokens').click())
        await settle()
        expect(container.textContent).toContain('pipeline 3')
        expect(button('Show older tokens')).toBeUndefined()
    })

    it('says so when it cannot copy, and when it did', async () => {
        await render('/tokens')
        await settle()
        await act(async () => {
            const input = container.querySelector('input[placeholder="release pipeline"]')
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, 'ci')
            input?.dispatchEvent(new Event('input', { bubbles: true }))
        })
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()

        vi.stubGlobal('navigator', { ...navigator, clipboard: undefined })
        await act(async () => button('Copy').click())
        await settle()
        expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/copy it yourself/)

        const writeText = vi.fn(async () => {})
        vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
        await act(async () => button('Copy').click())
        await settle()
        expect(writeText).toHaveBeenCalledWith(`grant_ci_${'Q'.repeat(49)}`)
        expect(button('Copied')).toBeDefined()
    })
})

describe('home', () => {
    beforeEach(() => {
        server.signedIn = true
    })

    it('asks someone in several organizations to choose one, then works in it', async () => {
        server.organizations = [
            { id: 'o-1', name: 'Acme', slug: 'acme' },
            { id: 'o-2', name: 'Beta', slug: 'beta' }
        ]
        await render('/')
        await settle()

        expect(container.textContent).toContain('Choose the organization to work in.')
        expect(container.textContent).not.toContain('API tokens')

        await act(async () => button('Work in Beta').click())
        await settle()
        expect(server.active).toBe('o-2')
        expect(container.textContent).toContain('working here')
        expect(button('Work in Acme')).toBeDefined()
        expect(container.textContent).toContain('API tokens')
    })

    it('forgets everything cached for the user who signs out', async () => {
        server.organizations = [{ id: 'o-1', name: 'Acme', slug: 'acme' }]
        const router = await render('/tokens')
        await settle()
        expect(queries.getQueryData(['projects'])).toBeDefined()

        await act(async () => router.navigate({ to: '/' }))
        await settle()
        server.signedIn = false
        await act(async () => button('Sign out').click())
        await settle()

        expect(queries.getQueryData(['projects'])).toBeUndefined()
        expect(router.state.location.pathname).toBe('/login')
    })
})
