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
import { Home, Organizations } from './home.tsx'
import { chooseLocale } from './i18n.ts'
import { Login } from './pages/login.tsx'
import { Setup } from './pages/setup.tsx'
import { Tokens } from './pages/tokens.tsx'
import { registerPasskey } from './passkey.ts'

vi.mock('./passkey.ts', () => ({
    signInWithPasskey: vi.fn(async () => {
        server.signedIn = true
    }),
    registerPasskey: vi.fn(),
    passkeyName: () => 'Test'
}))

const server = {
    signedIn: false,
    meDelay: 0,
    signOut: 200,
    setupRequired: false,
    /** Whether a server still being set up takes passkeys. */
    setupPasskey: false,
    loginPasskey: true,
    providers: [{ id: 'oidc', name: 'Acme SSO' }],
    metaStatus: 200,
    finished: 0,
    signIns: [] as unknown[],
    setupTokens: [] as string[],
    created: [] as unknown[],
    projects: [{ id: 'p-1', slug: 'web', name: 'Web' }],
    tokens: [] as Array<Record<string, unknown>>,
    createStatus: 201,
    organizations: [] as Array<{ id: string; name: string; slug: string }>,
    active: null as string | null,
    permissions: [] as string[],
    leaveRefusal: null as { status: number; body: Record<string, unknown> } | null,
    leaveHeld: null as Promise<Response> | null,
    leaveRequests: [] as string[],
    /** Who is signed in; a page opened for someone else is refused what it sends as theirs. */
    userId: 'u-1',
    /** What was sent with a viewer to the routes that act as whoever is signed in. */
    viewers: [] as Array<[string, string | null]>,
    /** Holds the answer to a new token until released. */
    hold: null as Promise<void> | null
}

const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** What acts as whoever is signed in. */
const ACTS = [
    '/api/auth/sign-out',
    '/api/auth/organization/leave',
    '/api/v1/me/active-org',
    '/api/auth/passkey/generate-register-options'
]
const WRITES = /^\/api\/v1\/(setup|tokens(\/[^/?]+)?)$/

function respond(url: string, init?: RequestInit): Response | Promise<Response> {
    if (ACTS.includes(url) || (WRITES.test(url) && /^(POST|DELETE)$/.test(init?.method ?? ''))) {
        const viewer = new Headers(init?.headers).get('x-grant-viewer')
        server.viewers.push([url, viewer])
        if (viewer !== null && viewer !== server.userId) {
            return json(409, { code: 'auth.session_changed', message: 'Another account is signed in now.' })
        }
    }

    if (url === '/api/v1/meta') {
        return server.metaStatus === 200
            ? json(200, {
                  version: 't',
                  edition: 'node',
                  setupRequired: server.setupRequired,
                  auth: {
                      providers: server.providers,
                      passkey: server.setupRequired ? server.setupPasskey : server.loginPasskey
                  }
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
        const authorization = (init?.headers as Record<string, string> | undefined)?.authorization
        server.setupTokens.push(authorization ?? '')
        return json(200, { expiresAt: '2026-12-10T10:00:00.000Z' })
    }

    if (url === '/api/auth/sign-in/social') {
        server.signIns.push(JSON.parse(String(init?.body)))
        return json(200, { url: 'https://idp.test/authorize' })
    }

    if (url === '/api/v1/me') {
        const answer = server.signedIn
            ? json(200, {
                  user: {
                      id: server.userId,
                      email: server.userId === 'u-1' ? 'owner@acme.test' : 'other@acme.test',
                      name: 'Owner',
                      isInstanceAdmin: false
                  },
                  organizations: server.organizations,
                  activeOrganizationId: server.active,
                  // As the server decides: the chosen one if still a member, else the only one.
                  workingOrganizationId:
                      server.organizations.find((organization) => organization.id === server.active)?.id ??
                      (server.organizations.length === 1 ? server.organizations[0]?.id : null) ??
                      null,
                  permissions: server.permissions
              })
            : json(401, { code: 'auth.unauthenticated', detail: 'Sign in to continue.' })

        return server.meDelay
            ? new Promise<Response>((resolve) => setTimeout(() => resolve(answer), server.meDelay))
            : answer
    }

    if (url === '/api/auth/passkey/list-user-passkeys') {
        return json(200, [])
    }

    if (url === '/api/auth/sign-out') {
        return server.signOut === 200
            ? json(200, {})
            : json(429, { code: 'rate_limited', detail: 'Too many requests.' })
    }

    if (url.startsWith('/api/v1/projects')) {
        return json(200, { items: server.projects, nextCursor: null })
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

    if (url === '/api/auth/organization/leave' && init?.method === 'POST') {
        const { organizationId } = JSON.parse(String(init.body)) as { organizationId: string }
        server.leaveRequests.push(organizationId)
        const held = server.leaveHeld
        if (held) {
            server.leaveHeld = null
            return held.then((response) => {
                if (response.status === 200) {
                    server.organizations = server.organizations.filter((each) => each.id !== organizationId)
                    if (server.active === organizationId) server.active = null
                }
                return response
            })
        }
        const refused = server.leaveRefusal
        if (refused) {
            server.leaveRefusal = null
            return json(refused.status, refused.body)
        }
        if (!server.organizations.some((each) => each.id === organizationId)) {
            return json(400, { code: 'MEMBER_NOT_FOUND', message: 'There is no such member.' })
        }
        server.organizations = server.organizations.filter((each) => each.id !== organizationId)
        if (server.active === organizationId) server.active = null
        return json(200, {
            id: `m-${organizationId}`,
            userId: 'u-1',
            organizationId,
            role: 'owner',
            createdAt: '2026-12-07T09:00:00.000Z',
            user: { id: 'u-1', name: 'Owner', email: 'owner@acme.test', image: null }
        })
    }

    if (url === '/api/v1/tokens' && init?.method === 'POST' && server.hold) {
        const held = server.hold

        server.hold = null
        return held.then(() => respond(url, init))
    }

    if (url === '/api/v1/tokens' && init?.method === 'POST') {
        if (server.createStatus !== 201) {
            return json(server.createStatus, {
                code: 'auth.forbidden',
                detail: 'Only owners and admins of the organization can manage API tokens.',
                words: { id: 'auth.forbidden.tokens' }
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
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/organizations',
                component: Organizations
            }),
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
        meDelay: 0,
        signOut: 200,
        setupRequired: false,
        setupPasskey: false,
        loginPasskey: true,
        providers: [{ id: 'oidc', name: 'Acme SSO' }],
        metaStatus: 200,
        finished: 0,
        signIns: [],
        setupTokens: [],
        created: [],
        projects: [{ id: 'p-1', slug: 'web', name: 'Web' }],
        tokens: [],
        createStatus: 201,
        organizations: [],
        active: null,
        permissions: [],
        leaveRefusal: null,
        leaveHeld: null,
        leaveRequests: [],
        userId: 'u-1',
        viewers: [],
        hold: null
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

afterEach(async () => {
    act(() => root.unmount())
    container.remove()
    await chooseLocale('en', false)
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

describe('the sign-in page', () => {
    const passkey = 'Sign in with a passkey'
    const sso = 'Continue with Acme SSO'

    it('says the sign-in page in Thai when Thai is chosen', async () => {
        await chooseLocale('th')
        await render('/login')
        await settle()

        expect(container.querySelector('h1')?.textContent).toBe('เข้าสู่ระบบ Grant')
        expect([...container.querySelectorAll('button')].map((each) => each.textContent)).toEqual([
            'เข้าสู่ระบบด้วย Passkey',
            'ดำเนินการต่อด้วย Acme SSO'
        ])
        expect(container.querySelector('.or')?.textContent).toBe('หรือ')
        expect(container.querySelector('.locale legend')?.textContent).toBe('ภาษา')
    })

    it('shows why a provider refused, and clears it before the next sign-in page', async () => {
        window.history.replaceState(null, '', '/login?error=AUTH_EMAIL_UNVERIFIED')
        await render('/login?error=AUTH_EMAIL_UNVERIFIED')
        await settle()

        expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/has not verified your email/)
        expect(window.location.search).toBe('')

        await act(async () => root.unmount())
        root = createRoot(container)
        queries = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        await render('/login')
        await settle()
        expect(container.querySelector('[role="alert"]')).toBeNull()
    })

    it('clears a refused provider when a new sign-in starts', async () => {
        const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
        window.history.replaceState(null, '', '/login?error=AUTH_EMAIL_UNVERIFIED')
        await render('/login?error=AUTH_EMAIL_UNVERIFIED')
        await settle()

        expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/has not verified your email/)

        await act(async () => button('Continue with Acme SSO').click())
        await settle()

        expect(container.querySelector('[role="alert"]')).toBeNull()
        assign.mockRestore()
    })

    it('writes a provider’s error in the language shown now', async () => {
        window.history.replaceState(null, '', '/login?error=AUTH_EMAIL_UNVERIFIED')
        await render('/login?error=AUTH_EMAIL_UNVERIFIED')
        await settle()

        expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/has not verified your email/)

        await chooseLocale('th')
        await settle()

        expect(container.querySelector('[role="alert"]')?.textContent).toContain(
            'ผู้ให้บริการที่คุณใช้เข้าสู่ระบบยังไม่ได้ยืนยันอีเมลของคุณ'
        )
    })

    it.each([
        ['passkeys only', true, false, [passkey]],
        ['providers only', false, true, [sso]],
        ['both', true, true, [passkey, sso]],
        ['neither', false, false, []]
    ])('offers %s', async (_case, passkeys, providers, buttons) => {
        Object.assign(server, { loginPasskey: passkeys, providers: providers ? server.providers : [] })
        await render('/login')
        await settle()

        expect([...container.querySelectorAll('button')].map((each) => each.textContent)).toEqual(buttons)
        expect(container.querySelector('.or') !== null).toBe(passkeys && providers)
        expect(container.querySelector('.door .locale')).not.toBeNull()
        // It can be given the focus on arrival, as after signing out.
        expect(container.querySelector('main')?.getAttribute('tabindex')).toBe('-1')
        expect(container.textContent?.includes('No sign-in method is set up')).toBe(buttons.length === 0)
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

    it.each([
        [
            true,
            false,
            'Sign in',
            ['Open the setup link, done', 'Sign in', 'Add a passkey', 'Name your organization']
        ],
        [
            false,
            true,
            'Name your organization',
            ['Open the setup link, done', 'Sign in, done', 'Name your organization']
        ]
    ])('shows where setup stands (passkeys %s, signed in %s)', async (passkeys, signedIn, at, steps) => {
        Object.assign(server, { setupPasskey: passkeys, signedIn })
        await render('/setup')
        await settle()

        const listed = [...container.querySelectorAll('[aria-label="Setup steps"] li')]
        expect(listed.map((each) => each.textContent)).toEqual(steps)
        expect(container.querySelector('[aria-current="step"]')?.textContent).toBe(at)
    })

    it('keeps the steps where a passkey cannot work', async () => {
        vi.stubGlobal('isSecureContext', false)
        Object.assign(server, { setupPasskey: true, signedIn: true })
        await render('/setup')
        await settle()

        expect(container.querySelector('h1')?.textContent).toBe('Passkeys cannot work here')
        expect(container.querySelector('[aria-current="step"]')?.textContent).toBe('Add a passkey')
    })

    it('takes a setup token pasted into the open page, checks it and clears the fragment', async () => {
        Object.assign(server, { setupRequired: true, setupPasskey: false, signedIn: false })
        window.sessionStorage.setItem('grant.setupToken', 'grant_setup_old')
        await render('/setup')
        await settle()
        expect(server.setupTokens.at(-1)).toBe('Bearer grant_setup_old')

        window.history.replaceState(null, '', '/setup#token=grant_setup_new')
        await act(async () => {
            window.dispatchEvent(new Event('hashchange'))
        })
        await settle()

        expect(window.location.hash).toBe('')
        expect(window.sessionStorage.getItem('grant.setupToken')).toBe('grant_setup_new')
        expect(server.setupTokens.at(-1)).toBe('Bearer grant_setup_new')
    })

    it('shows a refused provider and the blocked-storage warning when no setup link is kept', async () => {
        const get = vi.spyOn(window.sessionStorage, 'getItem').mockImplementation(() => {
            throw new DOMException('blocked', 'SecurityError')
        })
        window.history.replaceState(null, '', '/setup?error=AUTH_EMAIL_UNVERIFIED')
        await render('/setup?error=AUTH_EMAIL_UNVERIFIED')
        await settle()
        get.mockRestore()

        expect(container.textContent).toContain('Open the setup link the server printed')
        expect(
            [...container.querySelectorAll('[role="alert"]')].map((each) => each.textContent).join(' ')
        ).toMatch(/has not verified your email/)
        expect(container.textContent).toContain('This browser blocked keeping the setup link')
        expect(window.location.search).toBe('')
    })

    it('warns that the browser kept nothing when a stale session blocks adding a passkey', async () => {
        vi.stubGlobal('isSecureContext', true)
        Object.assign(server, { setupRequired: true, setupPasskey: true, signedIn: true })
        window.sessionStorage.clear()
        const set = vi.spyOn(window.sessionStorage, 'setItem').mockImplementation(() => {
            throw new DOMException('blocked', 'SecurityError')
        })
        window.history.replaceState(null, '', '/setup#token=grant_setup_x')
        await render('/setup#token=grant_setup_x')
        await settle()
        set.mockRestore()

        expect(container.querySelector('h1')?.textContent).toBe('Add a passkey')
        vi.mocked(registerPasskey).mockRejectedValueOnce(
            Object.assign(new Error('Sign in again.'), { code: 'SESSION_NOT_FRESH' })
        )
        await act(async () => button('Add a passkey on this device').click())
        await settle()

        expect(container.textContent).toContain('This browser blocked keeping the setup link')
        expect(button('Continue with Acme SSO')).toBeDefined()
    })

    it('clears a refused provider on setup when a new sign-in starts', async () => {
        const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
        window.history.replaceState(null, '', '/setup?error=AUTH_EMAIL_UNVERIFIED')
        await render('/setup?error=AUTH_EMAIL_UNVERIFIED')
        await settle()

        expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/has not verified your email/)

        await act(async () => button('Continue with Acme SSO').click())
        await settle()

        expect(container.querySelector('[role="alert"]')).toBeNull()
        assign.mockRestore()
    })

    it('shows why the provider refused, back on the setup page', async () => {
        window.history.replaceState(null, '', '/setup?error=AUTH_EMAIL_UNVERIFIED')
        await render('/setup?error=AUTH_EMAIL_UNVERIFIED')
        await settle()

        expect(container.textContent).toContain('Continue with Acme SSO')
        expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/has not verified your email/)

        await chooseLocale('th')
        await settle()

        expect(container.querySelector('[role="alert"]')?.textContent).toContain(
            'ผู้ให้บริการที่คุณใช้เข้าสู่ระบบยังไม่ได้ยืนยันอีเมลของคุณ'
        )
    })

    it('says when the browser kept nothing of the setup link before sign-in', async () => {
        window.sessionStorage.clear()
        server.setupRequired = true
        server.signedIn = false
        const setItem = vi.spyOn(window.sessionStorage, 'setItem').mockImplementation(() => {
            throw new DOMException('blocked', 'SecurityError')
        })

        window.history.replaceState(null, '', '/setup#token=grant_setup_x')
        await render('/setup#token=grant_setup_x')
        await settle()
        setItem.mockRestore()

        expect(container.textContent).toContain(
            'This browser blocked keeping the setup link for a provider sign-in.'
        )
        expect(container.textContent).toContain('Open the whole setup link again after signing in.')
        expect(container.textContent).toContain('Continue with Acme SSO')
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

    // Owning the first organization cannot be undone, and a passkey signs its holder in.
    it.each([
        ['finishes nothing', false, '/api/v1/setup'],
        ['adds no passkey', true, '/api/auth/passkey/generate-register-options']
    ])('%s once another is signed in, says why and shows who that is', async (_, passkeys, url) => {
        vi.stubGlobal('isSecureContext', true)
        Object.assign(server, { setupPasskey: passkeys, signedIn: true })
        vi.mocked(registerPasskey).mockImplementationOnce(async (api) => {
            await api.passkeyRegisterOptions()
        })
        await render('/setup')
        await settle()
        const listed = () =>
            vi.mocked(fetch).mock.calls.filter(([at]) => at === '/api/auth/passkey/list-user-passkeys').length
        const before = listed()

        server.userId = 'u-2'
        await act(async () => {
            if (passkeys) return button('Add a passkey on this device').click()

            for (const input of container.querySelectorAll('input')) {
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, 'acme')
                input.dispatchEvent(new Event('input', { bubbles: true }))
            }
        })
        if (!passkeys) await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()

        expect(server.viewers).toEqual([[url, 'u-1']])
        expect(server.finished).toBe(0)
        expect(container.textContent).toContain('Another account is signed in now.')
        expect(container.textContent).toContain('Signed in as other@acme.test')
        // Theirs are what decides the next step.
        expect(listed()).toBe(passkeys ? before + 1 : before)
    })
})

describe('API tokens', () => {
    beforeEach(() => {
        Object.assign(server, {
            signedIn: true,
            organizations: [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
            permissions: ['token.manage', 'release.create']
        })
    })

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

    it('says where to choose an organization, where none is worked in', async () => {
        server.organizations = [
            { id: 'o-2', name: 'Beta', slug: 'beta' },
            { id: 'o-3', name: 'Gamma', slug: 'gamma' }
        ]
        await render('/tokens')
        await settle()

        expect(container.textContent).toContain('Choose the organization to work in on the home page first.')
    })

    it('says which projects are archived where one is picked', async () => {
        server.projects = [
            { id: 'p-1', slug: 'web', name: 'Web' },
            { id: 'p-2', slug: 'old', name: 'Old app', archived: true } as (typeof server.projects)[number]
        ]
        await render('/tokens')
        await settle()

        expect([...container.querySelectorAll('option')].map((option) => option.textContent)).toEqual(
            expect.arrayContaining(['Web', 'Old app (archived)'])
        )
    })

    it('says in Thai why a token is refused', async () => {
        server.createStatus = 403
        await chooseLocale('th')
        await render('/tokens')
        await settle()
        await createToken('release pipeline')

        expect(container.textContent).toContain('เฉพาะเจ้าของและผู้ดูแลองค์กรจัดการ API token ได้')
        expect(container.textContent).not.toContain('Only owners and admins')
    })

    it('creates a token, shows it once, and lists it without it', async () => {
        await render('/tokens')
        await settle()
        // Nothing to choose but its name and lifetime: no token is offered more than announcing releases.
        expect(container.querySelector('input[type="checkbox"]')).toBeNull()
        expect(container.textContent).toContain('Starting a run takes a signed-in person.')
        await createToken('release pipeline')

        expect(server.created).toEqual([
            { project: 'p-1', name: 'release pipeline', scopes: ['release.create'], expiresInDays: 90 }
        ])
        expect(container.querySelector('[role="status"]')?.textContent).toContain(
            `grant_ci_${'Q'.repeat(49)}`
        )
        expect(container.textContent).toContain('grant_ci_AbCd…wXyZ')

        await act(async () => button('Done').click())
        expect(container.textContent).not.toContain(`grant_ci_${'Q'.repeat(49)}`)
    })

    it('says beside action.run, which a token made earlier may have, that it has no use', async () => {
        server.tokens = [
            {
                id: 't-old',
                kind: 'ci',
                projectId: 'p-1',
                name: 'old pipeline',
                display: 'grant_ci_AbCd…wXyZ',
                scopes: ['release.create', 'action.run'],
                expiresAt: '2027-03-09T10:00:00.000Z',
                lastUsedAt: null,
                revokedAt: null
            }
        ]
        await render('/tokens')
        await settle()

        expect(container.querySelector('tbody tr')?.textContent).toContain(
            'release.create, action.run (no use yet)'
        )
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

    it.each([
        ['creates no token', '/api/v1/tokens', () => createToken('ci')],
        ['revokes none', '/api/v1/tokens/t-9', () => act(async () => button('Revoke old pipeline').click())]
    ])('%s once another is signed in, though the page was read again since', async (_, url, ask) => {
        const old = { id: 't-9', projectId: 'p-1', name: 'old pipeline', scopes: [], revokedAt: null }
        server.tokens = [
            { ...old, kind: 'ci', display: 'grant_ci_Old0…', expiresAt: '2027-03-09T10:00:00.000Z' }
        ]
        vi.stubGlobal('confirm', () => true)
        await render('/tokens')
        await settle()
        // Read again, as when the tab is returned to.
        server.userId = 'u-2'
        await act(async () => queries.invalidateQueries({ queryKey: ['me'] }))
        await settle()
        const reads = () => vi.mocked(fetch).mock.calls.filter(([at]) => at === '/api/v1/me').length
        const before = reads()

        await ask()
        await settle()

        expect(server.viewers).toEqual([[url, 'u-1']])
        expect(server.created).toEqual([])
        expect(server.tokens).toEqual([expect.objectContaining({ id: 't-9', revokedAt: null })])
        expect(container.querySelector('[role="alert"]')?.textContent).toContain(
            'Another account is signed in now.'
        )
        expect(reads()).toBeGreaterThan(before)
    })

    it('explains that a token needs a project', async () => {
        server.projects = []
        await render('/tokens')
        await settle()

        expect(container.textContent).toMatch(/no project yet/)
    })
})

describe('API tokens, more', () => {
    beforeEach(() => {
        Object.assign(server, {
            signedIn: true,
            organizations: [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
            permissions: ['token.manage', 'release.create']
        })
    })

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
        server.permissions = ['token.manage']
    })

    it('links to API tokens only for those who may manage them', async () => {
        server.organizations = [{ id: 'o-1', name: 'Acme', slug: 'acme' }]
        server.permissions = ['project.create']
        await render('/organizations')
        await settle()

        expect(container.textContent).toContain('working here')
        expect(container.textContent).not.toContain('API tokens')
    })

    it('sends whoever is signed out from the Organizations page to sign in', async () => {
        server.signedIn = false
        const router = await render('/organizations')

        await settle()
        expect(router.state.location.pathname).toBe('/login')
    })

    it('keeps a loaded page when a later read of the server or the person fails', async () => {
        server.organizations = [{ id: 'o-1', name: 'Acme', slug: 'acme' }]
        await render('/organizations')
        await settle()
        expect(container.textContent).toContain('working here')

        const rest = globalThis.fetch
        vi.stubGlobal(
            'fetch',
            vi.fn(async (url: string, init?: RequestInit) =>
                url === '/api/v1/meta'
                    ? json(500, { detail: 'The server settings could not be read.' })
                    : rest(url, init)
            )
        )
        await act(async () => queries.invalidateQueries({ queryKey: ['meta'] }))
        await settle()
        expect(container.textContent).toContain('working here')
        expect(container.textContent).not.toContain('The server settings could not be read.')

        vi.stubGlobal(
            'fetch',
            vi.fn(async (url: string, init?: RequestInit) =>
                url === '/api/v1/me'
                    ? json(500, { detail: 'The person could not be read.' })
                    : rest(url, init)
            )
        )
        await act(async () => queries.invalidateQueries({ queryKey: ['me'] }))
        await settle()
        expect(container.textContent).toContain('working here')
        expect(container.textContent).not.toContain('The person could not be read.')
    })

    it('links to Members for those who may manage the organization', async () => {
        server.organizations = [{ id: 'o-1', name: 'Acme', slug: 'acme' }]
        server.permissions = ['org.manage']
        await render('/organizations')
        await settle()

        const link = container.querySelector('a[href="/members"]')
        expect(link).not.toBeNull()
        expect(link?.parentElement?.textContent).toContain('invitations to join it')
    })

    it('asks to choose again when the chosen organization is no longer theirs', async () => {
        server.organizations = [
            { id: 'o-2', name: 'Beta', slug: 'beta' },
            { id: 'o-3', name: 'Gamma', slug: 'gamma' }
        ]
        server.active = 'o-1'
        await render('/')
        await settle()

        expect(container.textContent).toContain('Choose the organization to work in.')
        expect(container.textContent).not.toContain('API tokens')
    })

    it('asks someone in several organizations to choose one, then works in it', async () => {
        server.organizations = [
            { id: 'o-1', name: 'Acme', slug: 'acme' },
            { id: 'o-2', name: 'Beta', slug: 'beta' }
        ]
        const router = await render('/')
        await settle()

        expect(container.textContent).toContain('Choose the organization to work in.')
        expect(container.textContent).not.toContain('API tokens')

        await act(async () => button('Work in Beta').click())
        await settle()
        expect(server.active).toBe('o-2')
        expect(container.textContent).toContain('Overview')

        await act(async () => router.navigate({ to: '/organizations' }))
        await settle()
        expect(container.textContent).toContain('working here')
        expect(button('Work in Acme')).toBeDefined()
        expect(container.textContent).toContain('API tokens')
    })

    it('offers Leave beside every organization, even to a member, and leaves one of two when the answer is late', async () => {
        const keyWarnings: unknown[][] = []
        const spy = vi.spyOn(console, 'error').mockImplementation((...args) => {
            if (String(args[0]).includes('unique "key"')) keyWarnings.push(args)
        })
        onTestFinished(() => spy.mockRestore())
        server.signedIn = true
        server.organizations = [
            { id: 'o-1', name: 'Acme', slug: 'acme' },
            { id: 'o-2', name: 'Beta', slug: 'beta' }
        ]
        server.active = 'o-1'
        server.permissions = []
        server.leaveHeld = new Promise<Response>((resolve) => {
            setTimeout(
                () =>
                    resolve(
                        json(200, {
                            id: 'm-o-2',
                            userId: 'u-1',
                            organizationId: 'o-2',
                            role: 'member',
                            createdAt: '2026-12-07T09:00:00.000Z'
                        })
                    ),
                15
            )
        })
        const router = await render('/organizations')
        await settle()

        const rows = () => [...container.querySelectorAll('li')]
        const leaveIn = (name: string) =>
            [
                ...(rows()
                    .find((row) => row.textContent?.includes(name))
                    ?.querySelectorAll('button') ?? [])
            ].find((each) => each.textContent === 'Leave organization')
        expect(rows()).toHaveLength(2)
        expect(
            rows().every((row) =>
                [...row.querySelectorAll('button')].some((each) => each.textContent === 'Leave organization')
            )
        ).toBe(true)
        expect(leaveIn('Acme')).toBeDefined()
        expect(leaveIn('Acme')?.getAttribute('aria-label')).toBe('Leave organization Acme')
        expect(leaveIn('Beta')).toBeDefined()
        expect(leaveIn('Beta')?.getAttribute('aria-label')).toBe('Leave organization Beta')
        queries.setQueryData(['other'], 'kept')
        server.meDelay = 15

        await act(async () => leaveIn('Beta')?.click())
        await settle()
        expect(container.querySelector('dialog')?.textContent).toContain('Leave Beta?')
        expect(container.querySelector('dialog')?.textContent).toContain(
            'Your project roles in Beta are taken away at once. A new invitation does not bring them back.'
        )
        const confirm = [...container.querySelectorAll<HTMLButtonElement>('dialog button')].find(
            (each) => each.textContent === 'Leave'
        )
        await act(async () => confirm?.click())
        await settle()

        expect(server.leaveRequests).toEqual(['o-2'])
        expect(container.textContent).not.toContain('Beta')
        expect(container.textContent).toContain('Acme')
        expect(container.querySelector('dialog')).toBeNull()
        expect(router.state.location.pathname).toBe('/organizations')
        // AccountHome's way: reset every query, keeping its cache entry, not clear the cache.
        expect(queries.getQueryData(['other'])).toBeUndefined()
        expect(queries.getQueryCache().find({ queryKey: ['other'] })).toBeDefined()
        expect(keyWarnings).toEqual([])
    })

    it('leaves the working organization when the answer is late, and works in the one left', async () => {
        server.signedIn = true
        server.organizations = [
            { id: 'o-1', name: 'Acme', slug: 'acme' },
            { id: 'o-2', name: 'Beta', slug: 'beta' }
        ]
        server.active = 'o-1'
        server.permissions = ['org.manage', 'token.manage']
        server.leaveHeld = new Promise<Response>((resolve) => {
            setTimeout(
                () =>
                    resolve(
                        json(200, {
                            id: 'm-o-1',
                            userId: 'u-1',
                            organizationId: 'o-1',
                            role: 'owner',
                            createdAt: '2026-12-07T09:00:00.000Z'
                        })
                    ),
                15
            )
        })
        const router = await render('/organizations')
        await settle()

        server.meDelay = 15
        const leaveAcme = [...container.querySelectorAll<HTMLButtonElement>('li button')].find(
            (each) => each.getAttribute('aria-label') === 'Leave organization Acme'
        )
        expect(leaveAcme).toBeDefined()
        await act(async () => leaveAcme?.click())
        await settle()
        expect(container.querySelector('dialog')?.textContent).toContain('Leave Acme?')
        const confirm = [...container.querySelectorAll<HTMLButtonElement>('dialog button')].find(
            (each) => each.textContent === 'Leave'
        )
        await act(async () => confirm?.click())
        await settle()

        expect(server.leaveRequests).toEqual(['o-1'])
        expect(server.active).toBeNull()
        expect(container.textContent).not.toContain('Acme')
        expect(container.textContent).toContain('Beta')
        expect(container.textContent).toContain('working here')
        expect(container.textContent).not.toContain('Work in Beta')
        expect(router.state.location.pathname).toBe('/organizations')
    })

    it('shows the server’s refusal when leaving is refused', async () => {
        server.signedIn = true
        server.organizations = [{ id: 'o-1', name: 'Acme', slug: 'acme' }]
        server.active = 'o-1'
        server.leaveRefusal = {
            status: 400,
            body: {
                code: 'YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER',
                message: 'You cannot leave the organization as the only owner.'
            }
        }
        await render('/organizations')
        await settle()

        await act(async () => button('Leave organization')?.click())
        await settle()
        expect(container.querySelector('dialog')?.textContent).toContain('Leave Acme?')
        const confirm = [...container.querySelectorAll<HTMLButtonElement>('dialog button')].find(
            (each) => each.textContent === 'Leave'
        )
        await act(async () => confirm?.click())
        await settle()

        expect(container.querySelector('dialog')?.textContent).toContain(
            'You cannot leave the organization as the only owner.'
        )
        expect(container.querySelector('dialog')?.textContent).toContain(
            'You are the only owner, so you cannot lower your role or leave. Make someone else an owner first.'
        )
        expect(container.textContent).toContain('Acme')
        await act(async () => {
            ;(container.querySelector('dialog') as HTMLDialogElement).close()
        })
        await settle()
        expect(container.querySelector('dialog')).toBeNull()
    })

    it('forgets cached answers when a leave lands after the page was left', async () => {
        server.signedIn = true
        server.organizations = [
            { id: 'o-1', name: 'Acme', slug: 'acme' },
            { id: 'o-2', name: 'Beta', slug: 'beta' }
        ]
        server.active = 'o-1'
        server.permissions = ['token.manage']
        let release = (_response: Response) => {}
        server.leaveHeld = new Promise<Response>((resolve) => {
            release = resolve
        })
        const router = await render('/organizations')
        await settle()

        const leaveBeta = [...container.querySelectorAll<HTMLButtonElement>('li button')].find(
            (each) => each.getAttribute('aria-label') === 'Leave organization Beta'
        )
        expect(leaveBeta).toBeDefined()
        await act(async () => leaveBeta?.click())
        await settle()
        const confirm = [...container.querySelectorAll<HTMLButtonElement>('dialog button')].find(
            (each) => each.textContent === 'Leave'
        )
        await act(async () => confirm?.click())
        await settle()

        queries.setQueryData(['other'], 'kept')
        await act(async () => router.navigate({ to: '/tokens' }))
        await settle()
        expect(router.state.location.pathname).toBe('/tokens')
        expect(container.querySelector('dialog')).toBeNull()

        await act(async () =>
            release(
                json(200, {
                    id: 'm-o-2',
                    userId: 'u-1',
                    organizationId: 'o-2',
                    role: 'member',
                    createdAt: '2026-12-07T09:00:00.000Z'
                })
            )
        )
        await settle()

        expect(server.leaveRequests).toEqual(['o-2'])
        expect(queries.getQueryData(['other'])).toBeUndefined()
        expect(router.state.location.pathname).toBe('/tokens')
    })

    it('asks again who is signed in when a leave answers 401', async () => {
        server.signedIn = true
        server.organizations = [{ id: 'o-1', name: 'Acme', slug: 'acme' }]
        server.active = 'o-1'
        server.permissions = ['org.manage']
        let release = (_response: Response) => {}
        server.leaveHeld = new Promise<Response>((resolve) => {
            release = resolve
        })
        const router = await render('/organizations')
        await settle()

        await act(async () => button('Leave organization')?.click())
        await settle()
        const confirm = [...container.querySelectorAll<HTMLButtonElement>('dialog button')].find(
            (each) => each.textContent === 'Leave'
        )
        await act(async () => confirm?.click())
        await settle()

        server.signedIn = false
        await act(async () =>
            release(json(401, { code: 'auth.unauthenticated', detail: 'Sign in to continue.' }))
        )
        await settle()

        expect(router.state.location.pathname).toBe('/login')
    })

    it('keeps the leave dialog open while the leave is under way', async () => {
        server.signedIn = true
        server.organizations = [{ id: 'o-1', name: 'Acme', slug: 'acme' }]
        server.active = 'o-1'
        server.permissions = ['org.manage']
        let release = (_response: Response) => {}
        server.leaveHeld = new Promise<Response>((resolve) => {
            release = resolve
        })
        await render('/organizations')
        await settle()

        await act(async () => button('Leave organization')?.click())
        await settle()
        const confirm = [...container.querySelectorAll<HTMLButtonElement>('dialog button')].find(
            (each) => each.textContent === 'Leave'
        )
        await act(async () => confirm?.click())
        await settle()

        const open = container.querySelector('dialog') as HTMLDialogElement
        const cancel = new Event('cancel', { bubbles: true, cancelable: true })
        await act(async () => {
            open.dispatchEvent(cancel)
        })
        expect(cancel.defaultPrevented).toBe(true)
        expect(container.querySelector('dialog')).not.toBeNull()
        expect(
            [...container.querySelectorAll<HTMLButtonElement>('dialog button')].every((each) => each.disabled)
        ).toBe(true)

        const key = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        await act(async () => void document.body.dispatchEvent(key))
        expect(key.defaultPrevented).toBe(true)
        // Closed by the browser all the same: it is there again for the answer.
        await act(async () => open.close())
        await settle()
        expect(container.querySelector('dialog')?.open).toBe(true)

        await act(async () =>
            release(
                json(200, {
                    id: 'm-o-1',
                    userId: 'u-1',
                    organizationId: 'o-1',
                    role: 'owner',
                    createdAt: '2026-12-07T09:00:00.000Z'
                })
            )
        )
        await settle()
        expect(container.querySelector('dialog')).toBeNull()
    })

    it('forgets everything cached for the user who signs out', async () => {
        server.organizations = [{ id: 'o-1', name: 'Acme', slug: 'acme' }]
        const router = await render('/tokens')
        await settle()
        expect(queries.getQueryData(['projects', 'o-1'])).toBeDefined()

        await act(async () => router.navigate({ to: '/organizations' }))
        await settle()
        server.signedIn = false
        await act(async () => button('Sign out').click())
        await settle()

        expect(queries.getQueryData(['projects', 'o-1'])).toBeUndefined()
        expect(router.state.location.pathname).toBe('/login')
    })
})

describe('the Organizations page once someone else is signed in', () => {
    const open = async () => {
        server.signedIn = true
        server.organizations = [
            { id: 'o-1', name: 'Acme', slug: 'acme' },
            { id: 'o-2', name: 'Beta', slug: 'beta' }
        ]
        server.active = 'o-1'
        await render('/organizations')
        await settle()
        expect(container.textContent).toContain('Signed in as owner@acme.test')
    }

    it.each([
        ['choosing an organization', 'Work in Beta', '/api/v1/me/active-org'],
        ['signing out', 'Sign out', '/api/auth/sign-out']
    ])('refuses %s, says why and shows who is signed in', async (_, label, url) => {
        await open()
        server.userId = 'u-2'

        await act(async () => button(label).click())
        await settle()

        expect(server.viewers).toEqual([[url, 'u-1']])
        expect(server.active).toBe('o-1')
        expect(container.textContent).toContain('Another account is signed in now.')
        expect(container.textContent).toContain('Signed in as other@acme.test')
    })

    it('leaves for the person who was asked, though the page shows another by then', async () => {
        await open()
        await act(async () => button('Leave organization').click())
        await settle()

        // Read again, as when the tab is returned to: the question stays, and is still the first person's.
        server.userId = 'u-2'
        await act(async () => queries.invalidateQueries({ queryKey: ['me'] }))
        await settle()
        expect(container.textContent).toContain('Signed in as other@acme.test')

        await act(async () => button('Leave').click())
        await settle()

        expect(server.viewers).toEqual([['/api/auth/organization/leave', 'u-1']])
        expect(server.leaveRequests).toEqual([])
        expect(container.querySelector('dialog')?.textContent).toContain('Another account is signed in now.')
    })
})

describe('home in Thai', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('says the organizations page in Thai, and switches back while it is shown', async () => {
        server.signedIn = true
        server.organizations = [{ id: 'o-1', name: 'Acme', slug: 'acme' }]
        server.permissions = ['org.manage']
        await chooseLocale('th')
        await render('/organizations')
        await settle()

        expect(container.textContent).toContain('เข้าสู่ระบบในชื่อ owner@acme.test')
        expect(container.textContent).toContain('ทำงานที่นี่')
        expect(container.textContent).toContain('เซิร์ฟเวอร์ t (node) · พรีอัลฟา')
        expect(container.querySelector('a[href="/projects"]')?.textContent).toBe('โปรเจกต์')
        expect(container.querySelector('a[href="/members"]')?.textContent).toBe('สมาชิก')
        expect(button('ออกจากองค์กร')).toBeDefined()
        expect(button('ออกจากองค์กร')?.getAttribute('aria-label')).toBe('ออกจากองค์กร Acme')
        expect(button('ออกจากระบบ')).toBeDefined()

        await chooseLocale('en', false)
        await settle()
        expect(container.textContent).toContain('Signed in as owner@acme.test.')
        expect(container.textContent).toContain('working here')
        expect(button('Sign out')).toBeDefined()
    })

    it('says an organization nobody joined in Thai, and passes on the words of a refusal', async () => {
        server.signedIn = true
        server.organizations = []
        await chooseLocale('th')
        await render('/organizations')
        await settle()

        expect(container.textContent).toContain('คุณยังไม่ได้อยู่ในองค์กร ขอให้ผู้ดูแลองค์กรเชิญคุณ')

        server.organizations = [{ id: 'o-1', name: 'Acme', slug: 'acme' }]
        server.signOut = 429
        await act(async () => queries.invalidateQueries({ queryKey: ['me'] }))
        await settle()
        await act(async () => button('ออกจากระบบ').click())
        await settle()

        expect(container.textContent).toContain('Too many requests.')
        expect(container.textContent).toContain('ออกจากระบบ')
    })
})

describe('API tokens, who may', () => {
    it('sends whoever is signed out to sign in', async () => {
        const router = await render('/tokens')

        await settle()
        expect(router.state.location.pathname).toBe('/login')
    })

    it('tells a member without token.manage whom to ask, with no form to fill in', async () => {
        Object.assign(server, {
            signedIn: true,
            organizations: [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
            permissions: ['project.create']
        })
        await render('/tokens')
        await settle()

        expect(container.textContent).toMatch(/Only owners and admins/)
        expect(container.querySelector('form')).toBeNull()
    })

    it('keeps the project picked while a token is being made for it', async () => {
        Object.assign(server, {
            signedIn: true,
            organizations: [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
            permissions: ['token.manage'],
            projects: [
                { id: 'p-1', slug: 'web', name: 'Web' },
                { id: 'p-2', slug: 'app', name: 'App' }
            ]
        })
        let release = () => {}
        server.hold = new Promise((resolve) => {
            release = resolve
        })

        await render('/tokens')
        await settle()
        await act(async () => {
            const input = container.querySelector('input[placeholder="release pipeline"]')
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, 'ci')
            input?.dispatchEvent(new Event('input', { bubbles: true }))
        })
        await act(async () => container.querySelector('form')?.requestSubmit())

        expect(container.querySelector('select')?.disabled).toBe(true)
        await act(async () => release())
        await settle()
        expect(container.querySelector('select')?.disabled).toBe(false)
        expect(container.querySelector('[role="status"]')?.textContent).toContain('Copy the token for ci')
    })

    it('does not show a new token under another project when the list changes', async () => {
        Object.assign(server, {
            signedIn: true,
            organizations: [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
            permissions: ['token.manage']
        })

        await render('/tokens')
        await settle()
        await act(async () => {
            const input = container.querySelector('input[placeholder="release pipeline"]')
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, 'ci')
            input?.dispatchEvent(new Event('input', { bubbles: true }))
        })
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()
        expect(container.querySelector('[role="status"]')?.textContent).toContain('Copy the token for ci')

        // Someone adds a project that sorts first, so it becomes the one shown without being picked.
        server.projects = [{ id: 'p-0', slug: 'api', name: 'API' }, ...server.projects]
        await act(async () => queries.invalidateQueries({ queryKey: ['projects'] }))
        await settle()

        expect(container.querySelector('select')?.value).toBe('p-0')
        expect(container.querySelector('[role="status"]')).toBeNull()
    })
})

describe('setup and API tokens in Thai', () => {
    it('says the setup page in Thai when the link is missing', async () => {
        Object.assign(server, { setupRequired: true, signedIn: false })
        window.sessionStorage.clear()
        await chooseLocale('th')

        await render('/setup')
        await settle()

        expect(container.querySelector('h1')?.textContent).toBe('ตั้งค่า Grant')
        expect(container.textContent).toContain('เปิดลิงก์ตั้งค่าที่เซิร์ฟเวอร์พิมพ์ตอนเริ่มทำงาน')
    })

    it('re-translates the token copy failure after a language switch', async () => {
        await chooseLocale('en', false)
        Object.assign(server, {
            signedIn: true,
            organizations: [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
            active: 'o-1',
            permissions: ['token.manage', 'release.create'],
            projects: [{ id: 'p-1', slug: 'web', name: 'Web' }]
        })
        await render('/tokens')
        await settle()
        const name = container.querySelector('input[placeholder="release pipeline"]')
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
        setter?.call(name, 'ci')
        name?.dispatchEvent(new Event('input', { bubbles: true }))
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()

        vi.stubGlobal('navigator', { ...navigator, clipboard: undefined })
        await act(async () => button('Copy').click())
        await settle()

        expect(container.querySelector('[role="alert"]')?.textContent).toContain('copy it yourself')

        await chooseLocale('th')
        await settle()

        expect(container.querySelector('[role="alert"]')?.textContent).toContain('คัดลอกเอง')
    })

    it('says API tokens in Thai when there is no project', async () => {
        Object.assign(server, {
            signedIn: true,
            organizations: [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
            active: 'o-1',
            permissions: ['token.manage', 'release.create'],
            projects: []
        })
        await chooseLocale('th')

        await render('/tokens')
        await settle()

        expect(container.querySelector('h1')?.textContent).toBe('API token')
        expect(container.textContent).toContain('องค์กรนี้ยังไม่มีโปรเจกต์')
        expect(container.textContent).toContain('สร้างโปรเจกต์')
    })
})
