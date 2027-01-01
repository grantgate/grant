// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The invitation page, with the real router and queries against a scripted server: the token stays in memory
// and this tab only, never in a request but the view and accept bodies.

import { focusManager, QueryClientProvider } from '@tanstack/react-query'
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
import type { InvitationOffer } from '../api.ts'
import { chooseLocale } from '../i18n.ts'
import { createQueryClient } from '../query-client.ts'
import { parsePlainSearch, stringifyPlainSearch } from '../search-params.ts'
import { Frame } from '../shell.tsx'
import { AcceptInvitation } from './invitation.tsx'

const passkey = vi.hoisted(() => ({ signIn: vi.fn(async () => {}) }))
vi.mock('../passkey.ts', () => ({ signInWithPasskey: passkey.signIn }))

const TOKEN = 'secret-token-for-test'
const KEY = 'grant.invitationToken.i-1'

const offer = (patch: Partial<InvitationOffer> = {}): InvitationOffer => ({
    organization: { id: 'o-1', name: 'Acme' },
    email: 'invited@acme.test',
    role: 'member',
    invitedBy: 'Alice',
    expiresAt: '2026-12-21T09:00:00.000Z',
    member: false,
    ...patch
})

type Answer = { status: number; body: Record<string, unknown>; headers?: Record<string, string> }
interface Request {
    method: string
    url: string
    headers: Record<string, string>
    body: unknown
    hash: string
}

const server = {
    signedIn: true,
    userId: 'u-1',
    email: 'invited@acme.test',
    working: null as string | null,
    view: { status: 200, body: offer() as unknown as Record<string, unknown> } as Answer | 'network',
    accept: {
        status: 200,
        body: { organization: { id: 'o-1', name: 'Acme' }, role: 'member' }
    } as Answer | 'network',
    accepted: 0,
    member: false,
    lostAccept: false,
    meProblem: null as Answer | null,
    signOutStatus: 200,
    requests: [] as Request[]
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers })

async function respond(url: string, init: RequestInit = {}) {
    const method = init.method ?? 'GET'
    const body = init.body === undefined ? undefined : JSON.parse(String(init.body))

    server.requests.push({
        method,
        url,
        headers: Object.fromEntries(
            Object.entries((init.headers ?? {}) as Record<string, string>).map(([name, value]) => [
                name.toLowerCase(),
                value
            ])
        ),
        body,
        hash: window.location.hash
    })

    if (url === '/api/v1/meta') {
        return json(200, {
            version: 't',
            auth: { providers: [{ id: 'oidc', name: 'Acme SSO' }], passkey: true }
        })
    }
    if (url === '/api/v1/me') {
        if (server.meProblem) {
            const { status, body } = server.meProblem

            return json(status, body)
        }
        return server.signedIn
            ? json(200, {
                  user: { id: server.userId, email: server.email, name: 'Invited Person' },
                  organizations: server.member ? [{ id: 'o-1', name: 'Acme', slug: 'acme' }] : [],
                  activeOrganizationId: server.working,
                  workingOrganizationId: server.working,
                  permissions: ['project.create']
              })
            : json(401, { code: 'auth.unauthenticated', detail: 'Sign in to continue.' })
    }
    if (url === '/api/auth/sign-in/social') return json(200, { url: 'https://idp.test/authorize' })
    if (url === '/api/auth/sign-out') {
        if (server.signOutStatus !== 200) {
            return json(server.signOutStatus, { code: 'rate_limited', detail: 'Too many requests.' })
        }
        server.signedIn = false
        return json(200, {})
    }

    const invitation = /^\/api\/v1\/invitations\/([^/]+)\/(view|accept)$/.exec(url)

    if (invitation) {
        const answer = invitation[2] === 'view' ? server.view : server.accept

        if (answer === 'network') {
            if (server.lostAccept && invitation[2] === 'accept') {
                server.accepted += 1
                server.member = true
                server.working = 'o-1'
                server.signedIn = true
                server.lostAccept = false
            }
            throw new TypeError('Failed to fetch')
        }
        if (answer.status === 200 && invitation[2] === 'accept') {
            server.accepted += 1
            server.member = true
            server.working = 'o-1'
            server.signedIn = true
        }
        return json(answer.status, answer.body, answer.headers)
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

async function render(path = '/invitations/i-1', hash = '') {
    window.history.replaceState(null, '', `${path}${hash}`)
    const rootRoute = createRootRoute({ component: Frame })
    const router = createRouter({
        parseSearch: parsePlainSearch,
        stringifySearch: stringifyPlainSearch,
        routeTree: rootRoute.addChildren([
            createRoute({ getParentRoute: () => rootRoute, path: '/', component: () => 'home' }),
            createRoute({ getParentRoute: () => rootRoute, path: '/login', component: () => 'login' }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/invitations/$id',
                component: AcceptInvitation
            })
        ]),
        history: createMemoryHistory({ initialEntries: [path] })
    })
    queries = createQueryClient({ retryDelay: 0 })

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
const button = (label: string) =>
    buttons().find((each) => each.textContent === label) as HTMLButtonElement | undefined
const press = async (label: string) => {
    const target = button(label)

    if (!target) throw new Error(`No button "${label}" in: ${container.textContent}`)
    await act(async () => target.click())
    await settle()
}

const stored = () =>
    [window.localStorage, window.sessionStorage].flatMap((store) =>
        Array.from({ length: store.length }, (_, at) => {
            const key = store.key(at) ?? ''

            return { key, value: store.getItem(key) ?? '' }
        })
    )

const cached = () =>
    JSON.stringify({
        queries: queries
            .getQueryCache()
            .getAll()
            .map((query) => ({ key: query.queryKey, state: query.state })),
        mutations: queries
            .getMutationCache()
            .getAll()
            .map((mutation) => ({ key: mutation.options.mutationKey, state: mutation.state }))
    })

const invitations = () => server.requests.filter((request) => request.url.includes('/invitations/'))

beforeEach(() => {
    Object.assign(server, {
        signedIn: true,
        userId: 'u-1',
        email: 'invited@acme.test',
        working: null,
        view: { status: 200, body: offer() as unknown as Record<string, unknown> },
        accept: {
            status: 200,
            body: { organization: { id: 'o-1', name: 'Acme' }, role: 'member' }
        },
        accepted: 0,
        member: false,
        lostAccept: false,
        meProblem: null,
        signOutStatus: 200,
        requests: []
    })
    passkey.signIn.mockClear()
    passkey.signIn.mockImplementation(async () => {
        server.signedIn = true
    })
    vi.stubGlobal(
        'fetch',
        vi.fn(
            (url: string, init?: RequestInit) =>
                new Promise<Response>((resolve, reject) => {
                    // Answers arrive in a later macrotask, as network answers do.
                    setTimeout(() => {
                        try {
                            resolve(respond(url, init))
                        } catch (caught) {
                            reject(caught)
                        }
                    }, 0)
                })
        )
    )
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    window.sessionStorage.clear()
    window.localStorage.clear()
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
})

afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    await chooseLocale('en', false)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    window.sessionStorage.clear()
    window.localStorage.clear()
    window.history.replaceState(null, '', '/')
})

describe('the invitation page', () => {
    it('takes the token out before any request and shows the invitation without accepting it', async () => {
        await render('/invitations/i-1', `#token=${TOKEN}`)

        expect([window.location.pathname, window.location.search, window.location.hash]).toEqual([
            '/invitations/i-1',
            '',
            ''
        ])
        expect(server.requests.every((request) => request.hash === '')).toBe(true)
        expect(container.querySelector('.side, header')).toBeNull()
        expect(container.textContent).toContain('You are invited to join Acme as Member.')
        expect(container.textContent).toContain('This invitation is for invited@acme.test.')
        expect(container.textContent).toContain('Invited by Alice.')
        expect(container.textContent).toContain('Signed in as invited@acme.test.')
        expect(invitations()).toEqual([
            expect.objectContaining({
                method: 'POST',
                url: '/api/v1/invitations/i-1/view',
                body: { token: TOKEN }
            })
        ])
        expect(server.accepted).toBe(0)
        expect(server.requests.some((request) => request.url.endsWith('/accept'))).toBe(false)
        expect(window.sessionStorage.getItem(KEY)).toBe(TOKEN)
    })

    it('shows a missing inviter as the server tells and words the role', async () => {
        server.view = {
            status: 200,
            body: offer({ role: 'owner, admin', invitedBy: null }) as unknown as Record<string, unknown>
        }
        await render('/invitations/i-1', `#token=${TOKEN}`)

        expect(container.textContent).toContain('Owner, Admin')
        expect(container.textContent).toContain('Invited by someone no longer in Grant.')
    })

    it('reads its own stored token on return without a fragment', async () => {
        window.sessionStorage.setItem(KEY, TOKEN)
        await render('/invitations/i-1')

        expect(invitations()).toEqual([
            expect.objectContaining({ url: '/api/v1/invitations/i-1/view', body: { token: TOKEN } })
        ])
        expect(container.textContent).toContain('You are invited to join Acme')
        expect(window.location.hash).toBe('')
    })

    it('lets a passkey sign in in place and continues on the same page', async () => {
        server.signedIn = false
        const router = await render('/invitations/i-1', `#token=${TOKEN}`)

        await press('Sign in with a passkey')

        expect(passkey.signIn).toHaveBeenCalledOnce()
        expect(router.state.location.pathname).toBe('/invitations/i-1')
        expect(window.location.pathname).toBe('/invitations/i-1')
        expect(invitations()).toContainEqual(
            expect.objectContaining({ url: '/api/v1/invitations/i-1/view', body: { token: TOKEN } })
        )
        expect(container.textContent).toContain('You are invited to join Acme')
    })

    it('reads the offer again for whoever is signed in now, without what happened before', async () => {
        server.accept = {
            status: 403,
            body: {
                code: 'invitation.other_address',
                detail: 'This invitation was sent to another address than invited@acme.test. Sign out, then sign in with the address that was invited.'
            }
        }
        await render('/invitations/i-1', `#token=${TOKEN}`)
        expect(container.textContent).toContain('You are invited to join Acme as Member.')
        await press('Accept invitation')
        expect(container.textContent).toContain('Sent to another address')

        server.userId = 'u-2'
        server.email = 'bob@acme.test'
        server.view = {
            status: 200,
            body: offer({
                email: 'bob@acme.test',
                organization: { id: 'o-2', name: 'Other' }
            }) as unknown as Record<string, unknown>
        }
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()

        expect(invitations().filter((request) => request.url.endsWith('/view'))).toHaveLength(2)
        expect(invitations().at(-1)).toMatchObject({
            url: '/api/v1/invitations/i-1/view',
            body: { token: TOKEN }
        })
        expect(container.textContent).toContain('Join Other')
        expect(container.textContent).toContain('Signed in as bob@acme.test.')
        expect(container.textContent).not.toContain('Sent to another address')
        expect(container.textContent).not.toContain('invited@acme.test')
        expect(button('Accept invitation')).toBeDefined()
    })

    it('drops the previous person’s offer and button when the new viewer cannot open it', async () => {
        await render('/invitations/i-1', `#token=${TOKEN}`)
        expect(button('Accept invitation')).toBeDefined()

        server.userId = 'u-2'
        server.email = 'bob@acme.test'
        server.view = {
            status: 403,
            body: {
                code: 'invitation.other_address',
                detail: 'This invitation was sent to another address than bob@acme.test. Sign out, then sign in with the address that was invited.'
            }
        }
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()

        expect(invitations().filter((request) => request.url.endsWith('/view'))).toHaveLength(2)
        expect(container.textContent).toContain('Sent to another address')
        expect(container.textContent).toContain('Signed in as bob@acme.test.')
        expect(button('Accept invitation')).toBeUndefined()
    })

    it('takes a token pasted into the open page from the no-token state and starts over', async () => {
        await render('/invitations/i-1')
        expect(container.textContent).toContain('Open the whole link from your invitation again')

        await act(async () => {
            window.history.replaceState(null, '', '/invitations/i-1#token=pasted-token')
            window.dispatchEvent(new Event('hashchange'))
        })
        await settle()

        expect(window.location.hash).toBe('')
        expect(window.sessionStorage.getItem(KEY)).toBe('pasted-token')
        expect(invitations()).toEqual([
            expect.objectContaining({
                url: '/api/v1/invitations/i-1/view',
                body: { token: 'pasted-token' }
            })
        ])
        expect(container.textContent).toContain('You are invited to join Acme as Member.')
    })

    it('takes a new token pasted after an unusable link and starts over', async () => {
        server.view = {
            status: 404,
            body: {
                code: 'invitation.unusable',
                detail: 'This invitation link does not work. It may be incomplete, more than 7 days old, used or withdrawn. Ask whoever invited you for a new one.'
            }
        }
        await render('/invitations/i-1', `#token=${TOKEN}`)
        expect(container.textContent).toContain('more than 7 days old, used or withdrawn')
        expect(window.sessionStorage.getItem(KEY)).toBeNull()
        server.view = { status: 200, body: offer() as unknown as Record<string, unknown> }

        await act(async () => {
            window.history.replaceState(null, '', '/invitations/i-1#token=new-token')
            window.dispatchEvent(new Event('hashchange'))
        })
        await settle()

        expect(window.location.hash).toBe('')
        expect(window.sessionStorage.getItem(KEY)).toBe('new-token')
        expect(invitations().at(-1)).toMatchObject({
            url: '/api/v1/invitations/i-1/view',
            body: { token: 'new-token' }
        })
        expect(container.textContent).toContain('You are invited to join Acme as Member.')
    })

    it('goes on when the accept answer is lost but the person has joined', async () => {
        server.accept = 'network'
        server.lostAccept = true
        const router = await render('/invitations/i-1', `#token=${TOKEN}`)

        await press('Accept invitation')

        expect(server.accepted).toBe(1)
        expect(server.member).toBe(true)
        expect(router.state.location.pathname).toBe('/')
        expect(window.sessionStorage.getItem(KEY)).toBeNull()
    })

    it('keeps an offer already on the page when a later read is refused', async () => {
        await render('/invitations/i-1', `#token=${TOKEN}`)
        expect(container.textContent).toContain('You are invited to join Acme as Member.')
        server.view = {
            status: 429,
            body: { code: 'rate_limited', detail: 'Wait a minute, then try again.' }
        }

        await act(async () => {
            await queries.refetchQueries({ queryKey: ['invitation', 'i-1', 'u-1'] })
        })
        await settle()

        expect(container.textContent).toContain('You are invited to join Acme as Member.')
        expect(container.textContent).not.toContain('Wait a minute, then try again.')
        expect(button('Accept invitation')).toBeDefined()
    })

    it('offers to try the offer again after a view says the sign-in is not known', async () => {
        server.view = { status: 401, body: { code: 'auth.unauthenticated', detail: 'Sign in.' } }
        await render('/invitations/i-1', `#token=${TOKEN}`)

        expect(container.textContent).toContain('Checking your sign-in…')
        expect(button('Try again')).toBeDefined()
        const askedMe = server.requests.filter(
            (request) => request.url === '/api/v1/me' && request.method === 'GET'
        ).length

        server.view = { status: 200, body: offer() as unknown as Record<string, unknown> }
        await press('Try again')

        expect(
            server.requests.filter((request) => request.url === '/api/v1/me' && request.method === 'GET')
        ).toHaveLength(askedMe)
        expect(container.textContent).toContain('You are invited to join Acme as Member.')
    })

    it('asks again who is signed in when accepting is answered 401, and keeps the offer', async () => {
        server.accept = { status: 401, body: { code: 'auth.unauthenticated', detail: 'Sign in.' } }
        await render('/invitations/i-1', `#token=${TOKEN}`)
        const askedMe = server.requests.filter(
            (request) => request.url === '/api/v1/me' && request.method === 'GET'
        ).length

        await press('Accept invitation')

        expect(
            server.requests.filter((request) => request.url === '/api/v1/me' && request.method === 'GET')
                .length
        ).toBeGreaterThan(askedMe)
        expect(container.textContent).toContain('You are invited to join Acme as Member.')
        expect(container.textContent).not.toContain('Sign in.')
    })

    it('offers to check who is signed in again when that read fails', async () => {
        server.meProblem = {
            status: 503,
            body: { code: 'unavailable', detail: 'Could not check the sign-in.' }
        }
        await render('/invitations/i-1', `#token=${TOKEN}`)

        expect(container.textContent).toContain('Could not check the sign-in.')
        server.meProblem = null
        await press('Try again')

        expect(container.textContent).toContain('You are invited to join Acme as Member.')
    })

    it('says why signing out failed, and keeps the token', async () => {
        server.view = {
            status: 403,
            body: {
                code: 'invitation.other_address',
                detail: 'This invitation was sent to another address than stranger@acme.test. Sign out, then sign in with the address that was invited.'
            }
        }
        server.email = 'stranger@acme.test'
        await render('/invitations/i-1', `#token=${TOKEN}`)
        server.signOutStatus = 429

        await press('Sign out and use another address')

        expect(
            [...container.querySelectorAll('[role="alert"]')].map((each) => each.textContent).join(' ')
        ).toContain('Too many requests.')
        expect(window.sessionStorage.getItem(KEY)).toBe(TOKEN)
    })

    it('shows a refusal to accept that is not about the address, and leaves the button there', async () => {
        server.accept = {
            status: 409,
            body: { code: 'invitation.organization_full', detail: 'This organization takes no more members.' }
        }
        await render('/invitations/i-1', `#token=${TOKEN}`)

        await press('Accept invitation')

        expect(container.querySelector('[role="alert"]')?.textContent).toContain('takes no more members')
        expect(button('Accept invitation')).toBeDefined()
        expect(window.sessionStorage.getItem(KEY)).toBe(TOKEN)
    })
    it('does not read one invitation’s stored token for another', async () => {
        window.sessionStorage.setItem('grant.invitationToken.i-1', 'token-one')
        await render('/invitations/i-2')

        expect(container.textContent).toContain('Open the whole link from your invitation again')
        expect(invitations()).toEqual([])
    })

    it('keeps the token for this tab when a provider sign-in leaves the page, and returns to the path alone', async () => {
        server.signedIn = false
        const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
        await render('/invitations/i-1', `#token=${TOKEN}`)

        expect(button('Sign in with a passkey')).toBeDefined()
        expect(button('Continue with Acme SSO')).toBeDefined()
        await press('Continue with Acme SSO')

        const signIn = server.requests.find((request) => request.url === '/api/auth/sign-in/social')
        expect(signIn?.body).toEqual({
            provider: 'oidc',
            callbackURL: '/invitations/i-1',
            errorCallbackURL: '/invitations/i-1'
        })
        expect(JSON.stringify(signIn)).not.toContain(TOKEN)
        expect(assign).toHaveBeenCalledWith('https://idp.test/authorize')
        expect(window.sessionStorage.getItem(KEY)).toBe(TOKEN)
        expect([window.location.pathname, window.location.search, window.location.hash]).toEqual([
            '/invitations/i-1',
            '',
            ''
        ])
    })

    it('goes on with the token in memory when storage is blocked, and says to open the link again after signing in', async () => {
        server.signedIn = false
        const setItem = vi.spyOn(window.sessionStorage, 'setItem').mockImplementation(() => {
            throw new DOMException('blocked', 'SecurityError')
        })
        await render('/invitations/i-1', `#token=${TOKEN}`)
        setItem.mockRestore()

        expect(window.location.hash).toBe('')
        expect(window.sessionStorage.length).toBe(0)
        expect(container.textContent).toContain('Open the whole link again after signing in.')
        await press('Sign in with a passkey')

        expect(invitations()).toContainEqual(
            expect.objectContaining({ url: '/api/v1/invitations/i-1/view', body: { token: TOKEN } })
        )
        expect(container.textContent).toContain('You are invited to join Acme')
    })

    it('tells someone signed in with another address which one it is, and lets them sign out', async () => {
        server.email = 'stranger@acme.test'
        server.view = {
            status: 403,
            body: {
                code: 'invitation.other_address',
                detail: 'This invitation was sent to another address than stranger@acme.test. Sign out, then sign in with the address that was invited.'
            }
        }
        await render('/invitations/i-1', `#token=${TOKEN}`)

        expect(container.textContent).toContain('Signed in as stranger@acme.test.')
        expect(button('Sign out and use another address')).toBeDefined()
        await press('Sign out and use another address')

        const signedOut = server.requests.find((request) => request.url === '/api/auth/sign-out')
        expect(signedOut?.headers['x-grant-viewer']).toBe('u-1')
        expect(container.textContent).toContain('Sign in with a passkey')
        expect(container.textContent).toContain('Continue with Acme SSO')
        expect(window.sessionStorage.getItem(KEY)).toBe(TOKEN)
    })

    it('says when the person is already a member, and keeps the token until they leave', async () => {
        server.view = { status: 200, body: offer({ member: true }) as unknown as Record<string, unknown> }
        const router = await render('/invitations/i-1', `#token=${TOKEN}`)

        expect(container.textContent).toContain('You are a member of Acme already.')
        expect(button('Accept invitation')).toBeUndefined()
        expect(window.sessionStorage.getItem(KEY)).toBeNull()
        await press('Go to Grant')

        expect(window.sessionStorage.getItem(KEY)).toBeNull()
        expect(router.state.location.pathname).toBe('/')
    })

    it('says when accepting finds the person already a member, removing the token', async () => {
        server.accept = {
            status: 409,
            body: {
                code: 'invitation.already_member',
                detail: 'You are a member of Acme already.',
                organizationId: 'o-1'
            }
        }
        await render('/invitations/i-1', `#token=${TOKEN}`)
        await press('Accept invitation')

        expect(container.textContent).toContain('You are a member of Acme already.')
        expect(window.sessionStorage.getItem(KEY)).toBeNull()
    })

    it('shows the same words for an unusable link, removes the token, and does not guess why', async () => {
        const detail =
            'This invitation link does not work. It may be incomplete, more than 7 days old, used or withdrawn. Ask whoever invited you for a new one.'
        server.view = { status: 404, body: { code: 'invitation.unusable', detail } }
        await render('/invitations/i-1', `#token=${TOKEN}`)

        expect(container.textContent).toContain(detail)
        expect(button('Accept invitation')).toBeUndefined()
        expect(window.sessionStorage.getItem(KEY)).toBeNull()
        expect(container.textContent).not.toContain(TOKEN)
        expect(cached()).not.toContain(TOKEN)
    })

    it('says in Thai why a link is refused, and marks a sentence it has no Thai for', async () => {
        const detail = 'This invitation was sent to another address than invited@acme.test.'
        server.view = {
            status: 403,
            body: {
                code: 'invitation.other_address',
                detail,
                words: { id: 'invitation.other_address', params: { email: 'invited@acme.test' } }
            }
        }
        await chooseLocale('th')
        await render('/invitations/i-1', `#token=${TOKEN}`)

        expect(container.textContent).toContain('คำเชิญนี้ส่งไปอีเมลอื่น ไม่ใช่ invited@acme.test')
        expect(container.textContent).not.toContain(detail)

        await act(async () => root.unmount())
        root = createRoot(container)
        server.view = {
            status: 404,
            body: { code: 'invitation.unusable', detail: 'This invitation link does not work.' }
        }
        await render('/invitations/i-1', `#token=${TOKEN}`)

        expect(container.querySelector('p[lang="en"]')?.textContent).toBe(
            'This invitation link does not work.'
        )
    })

    it('says in Thai that a link no longer works', async () => {
        server.view = {
            status: 404,
            body: {
                code: 'invitation.unusable',
                detail: 'This invitation link does not work.',
                words: { id: 'invitation.unusable' }
            }
        }
        await chooseLocale('th')
        await render('/invitations/i-1', `#token=${TOKEN}`)

        expect(container.textContent).toContain('ขอลิงก์ใหม่จากคนที่เชิญคุณ')
        expect(container.querySelector('p[lang="en"]')).toBeNull()
    })

    it('removes the token when accepting says the link is gone', async () => {
        server.accept = {
            status: 404,
            body: {
                code: 'invitation.unusable',
                detail: 'This invitation link does not work. It may be incomplete, more than 7 days old, used or withdrawn. Ask whoever invited you for a new one.'
            }
        }
        await render('/invitations/i-1', `#token=${TOKEN}`)
        await press('Accept invitation')

        expect(container.textContent).toContain('more than 7 days old, used or withdrawn')
        expect(window.sessionStorage.getItem(KEY)).toBeNull()
    })

    it('shows a rate limit once, in the server’s words, without trying again by itself', async () => {
        server.view = {
            status: 429,
            body: { code: 'rate_limited', detail: 'Wait a minute, then try again.' },
            headers: { 'retry-after': '60' }
        }
        await render('/invitations/i-1', `#token=${TOKEN}`)

        expect(container.textContent).toContain('Wait a minute, then try again.')
        expect(invitations().filter((request) => request.url.endsWith('/view'))).toHaveLength(1)
        expect(button('Accept invitation')).toBeUndefined()
    })

    it('says the server cannot be reached and offers to try again', async () => {
        server.view = 'network'
        await render('/invitations/i-1', `#token=${TOKEN}`)

        expect(container.textContent).toContain(
            'Grant could not be reached. Check your connection, then try again.'
        )
        server.view = { status: 200, body: offer() as unknown as Record<string, unknown> }
        await press('Try again')

        expect(container.textContent).toContain('You are invited to join Acme as Member.')
    })

    it('keeps the token when an invitation is sent to another address during accept, and can sign out', async () => {
        server.accept = {
            status: 403,
            body: {
                code: 'invitation.other_address',
                detail: 'This invitation was sent to another address than invited@acme.test. Sign out, then sign in with the address that was invited.'
            }
        }
        await render('/invitations/i-1', `#token=${TOKEN}`)
        await press('Accept invitation')

        expect(container.textContent).toContain('Signed in as invited@acme.test.')
        expect(button('Sign out and use another address')).toBeDefined()
        expect(window.sessionStorage.getItem(KEY)).toBe(TOKEN)
    })
    it('says to open the whole link when there is no token at all', async () => {
        await render('/invitations/i-1')

        expect(container.textContent).toContain('Open the whole link from your invitation again')
        expect(button('Accept invitation')).toBeUndefined()
        expect(invitations()).toEqual([])
        expect(stored()).toEqual([])
    })
    it('keeps the token only in this tab and sends it only in the view and accept bodies', async () => {
        const router = await render('/invitations/i-1', `#token=${TOKEN}`)

        for (const request of server.requests) {
            const outsideBody = JSON.stringify({
                method: request.method,
                url: request.url,
                headers: request.headers,
                hash: request.hash
            })
            expect(outsideBody).not.toContain(TOKEN)
            if (request.url.endsWith('/view') || request.url.endsWith('/accept')) {
                expect(request.body).toEqual({ token: TOKEN })
            } else {
                expect(JSON.stringify(request.body ?? null)).not.toContain(TOKEN)
            }
        }
        expect(stored()).toEqual([{ key: KEY, value: TOKEN }])
        expect(window.document.cookie).not.toContain(TOKEN)
        expect(cached()).not.toContain(TOKEN)
        expect(
            JSON.stringify(
                queries
                    .getQueryCache()
                    .getAll()
                    .map((query) => query.queryKey)
            )
        ).not.toContain(TOKEN)
        const viewsBefore = server.requests.filter((request) => request.url.endsWith('/view')).length

        await press('Accept invitation')

        expect(server.requests.filter((request) => request.url.endsWith('/view'))).toHaveLength(viewsBefore)
        expect(server.accepted).toBe(1)
        expect(
            server.requests.find((request) => request.url === '/api/v1/invitations/i-1/accept')
        ).toMatchObject({
            body: { token: TOKEN }
        })
        expect(router.state.location.pathname).toBe('/')
        expect(server.working).toBe('o-1')
        const acceptAt = server.requests.findIndex((request) => request.url.endsWith('/accept'))
        const meAgain = server.requests
            .map((request, at) => ({ request, at }))
            .filter(({ request }) => request.url === '/api/v1/me' && request.method === 'GET')
            .some(({ at }) => at > acceptAt)
        expect(meAgain).toBe(true)
        expect(
            queries.getQueryData<{ workingOrganizationId: string | null }>(['me'])?.workingOrganizationId
        ).toBe('o-1')
        expect(stored()).toEqual([])
        expect(cached()).not.toContain(TOKEN)
        for (const request of server.requests) {
            expect(request.url).not.toContain(TOKEN)
            expect(JSON.stringify(request.headers)).not.toContain(TOKEN)
        }
    })

    it('reads the offer once, and not again when the tab comes back', async () => {
        await render('/invitations/i-1', `#token=${TOKEN}`)
        const views = () => server.requests.filter((request) => request.url.endsWith('/view')).length
        expect(views()).toBe(1)

        // Make the cached offer stale without reading it again, then bring the tab back into focus.
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['invitation'], refetchType: 'none' })
        })
        await act(async () => {
            focusManager.setFocused(false)
            focusManager.setFocused(true)
        })
        await settle()

        expect(views()).toBe(1)
    })

    it('keeps the offer and shows the error when a background sign-in read fails', async () => {
        await render('/invitations/i-1', `#token=${TOKEN}`)
        expect(container.textContent).toContain('You are invited to join Acme as Member.')
        server.meProblem = {
            status: 404,
            body: { code: 'not_found', detail: 'Your sign-in could not be read.' }
        }
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()

        expect(container.textContent).toContain('You are invited to join Acme as Member.')
        expect(
            [...container.querySelectorAll('[role="alert"]')].map((each) => each.textContent).join(' ')
        ).toContain('Your sign-in could not be read.')
    })

    it('shows the refusal when accepting is refused and the recovery sign-in read fails', async () => {
        server.accept = {
            status: 409,
            body: { code: 'invitation.organization_full', detail: 'This organization is full.' }
        }
        await render('/invitations/i-1', `#token=${TOKEN}`)
        expect(container.textContent).toContain('You are invited to join Acme as Member.')
        server.meProblem = {
            status: 404,
            body: { code: 'not_found', detail: 'Your sign-in could not be read.' }
        }
        await press('Accept invitation')

        expect(container.textContent).toContain('You are invited to join Acme as Member.')
        expect(container.textContent).toContain('This organization is full.')
    })

    it('does not navigate home when the accept answer arrives after leaving the page', async () => {
        let release = (_response: Response) => {}
        vi.stubGlobal(
            'fetch',
            vi.fn((url: string, init?: RequestInit) =>
                String(url).endsWith('/accept')
                    ? new Promise<Response>((resolve) => {
                          release = resolve
                      })
                    : Promise.resolve().then(() => respond(url, init))
            )
        )
        const router = await render('/invitations/i-1', `#token=${TOKEN}`)
        await press('Accept invitation')
        await act(async () => root.unmount())

        await act(async () => {
            release(json(200, { organization: { id: 'o-1', name: 'Acme' }, role: 'member' }))
        })
        await settle()

        expect(router.state.location.pathname).toBe('/invitations/i-1')
    })

    it('shows a refused provider and the blocked-storage note when the page kept no token', async () => {
        const get = vi.spyOn(window.sessionStorage, 'getItem').mockImplementation(() => {
            throw new DOMException('blocked', 'SecurityError')
        })
        window.history.replaceState(null, '', '/invitations/i-1?error=AUTH_EMAIL_UNVERIFIED')
        await render('/invitations/i-1?error=AUTH_EMAIL_UNVERIFIED')
        await settle()
        get.mockRestore()

        expect(container.textContent).toContain('Open the whole link from your invitation again')
        expect(
            [...container.querySelectorAll('[role="alert"]')].map((each) => each.textContent).join(' ')
        ).toMatch(/has not verified your email/)
        expect(container.textContent).toContain('This browser blocked keeping the link')
        expect(window.location.search).toBe('')
    })
})

describe('the invitation page in Thai', () => {
    it('marks the English of a member already, found when accepting', async () => {
        await chooseLocale('th')
        server.accept = {
            status: 409,
            body: {
                code: 'invitation.already_member',
                detail: 'You are a member of Acme already.',
                organizationId: 'o-1'
            }
        }
        await render('/invitations/i-1', `#token=${TOKEN}`)
        await press('รับคำเชิญ')

        expect(container.querySelector('p[lang="en"]')?.textContent).toBe('You are a member of Acme already.')
    })

    it('says the invitation in Thai and keeps an accept refusal', async () => {
        await chooseLocale('th')
        server.accept = {
            status: 403,
            body: {
                code: 'invitation.other_address',
                detail: 'This invitation was sent to another address.'
            }
        }

        await render('/invitations/i-1', `#token=${TOKEN}`)
        expect(container.textContent).toContain('คุณได้รับเชิญให้เข้าร่วม Acme ในบทบาท สมาชิก')
        expect(container.textContent).toContain('คำเชิญนี้สำหรับ invited@acme.test')

        await press('รับคำเชิญ')
        expect(container.textContent).toContain('ส่งไปยังอีกที่อยู่')
        expect(container.textContent).toContain('This invitation was sent to another address.')
    })
})
