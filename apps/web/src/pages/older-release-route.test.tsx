// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The settings of the older release route, with the real router and queries against a scripted server that
// answers as `/api/v1/legacy-release` does.

import { type QueryClient, QueryClientProvider } from '@tanstack/react-query'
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
import type { LegacyReleaseSettings } from '../api.ts'
import { Home } from '../home.tsx'
import { createQueryClient } from '../query-client.ts'
import { OlderReleaseRoute } from './older-release-route.tsx'

const SECRET = 'correct-horse-battery-staple-correct-horse'

type Answer = { status: number; body: unknown }

const server = {
    user: { id: 'u-1', email: 'owner@acme.test' },
    permissions: ['org.manage'] as string[],
    settings: { status: 200, body: {} } as Answer,
    secret: null as Answer | null,
    /** Holds back the answer to a save until it resolves. */
    held: null as Promise<void> | null,
    requests: [] as Array<{ method: string; url: string; headers: Record<string, string>; body: unknown }>
}

const saved = (patch: Partial<LegacyReleaseSettings> = {}): Answer => ({
    status: 200,
    body: {
        repositories: {},
        readable: true,
        secret: { version: 2, fingerprint: 'ab12cd34', updatedAt: '2026-12-11T10:00:00.000Z' },
        ...patch
    }
})

const problem = (status: number, code: string, detail: string, more: object = {}): Answer => ({
    status,
    body: { code, detail, ...more }
})

function respond(url: string, init: RequestInit = {}): Answer {
    const method = init.method ?? 'GET'

    server.requests.push({
        method,
        url,
        headers: (init.headers ?? {}) as Record<string, string>,
        body: init.body === undefined ? undefined : JSON.parse(init.body as string)
    })

    if (url === '/api/v1/meta') {
        return { status: 200, body: { version: 't', edition: 'node', setupRequired: false } }
    }

    if (url === '/api/v1/me') {
        return {
            status: 200,
            body: {
                user: server.user,
                organizations: [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
                activeOrganizationId: 'o-1',
                workingOrganizationId: 'o-1',
                permissions: server.permissions
            }
        }
    }

    if (url === '/api/v1/legacy-release/secret' && method === 'PUT') {
        return (
            server.secret ?? {
                status: 200,
                body: { secret: { version: 3, fingerprint: 'ef56', updatedAt: '2026-12-25T00:00:00.000Z' } }
            }
        )
    }

    if (url === '/api/v1/legacy-release' && method === 'GET') {
        return server.settings
    }

    throw new Error(`unexpected ${method} ${url}`)
}

let container: HTMLDivElement
let root: Root
let queries: QueryClient

beforeEach(() => {
    Object.assign(server, {
        user: { id: 'u-1', email: 'owner@acme.test' },
        permissions: ['org.manage'],
        settings: saved(),
        secret: null,
        held: null,
        requests: []
    })
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
            const answer = respond(url, init)

            if (init?.method === 'PUT') await server.held

            return new Response(JSON.stringify(answer.body), { status: answer.status })
        })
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

async function settle() {
    for (let round = 0; round < 10; round += 1) {
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 5))
        })
    }
}

async function render(path = '/older-release-route') {
    const rootRoute = createRootRoute()
    const router = createRouter({
        routeTree: rootRoute.addChildren([
            createRoute({ getParentRoute: () => rootRoute, path: '/', component: Home }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/older-release-route',
                component: OlderReleaseRoute
            })
        ]),
        history: createMemoryHistory({ initialEntries: [path] })
    })
    queries = createQueryClient()

    await act(async () => {
        root.render(
            <QueryClientProvider client={queries}>
                <RouterProvider router={router} />
            </QueryClientProvider>
        )
    })
    await settle()
}

const text = () => container.textContent ?? ''
const alerts = () => [...container.querySelectorAll('[role="alert"]')].map((each) => each.textContent)
const secretField = () => container.querySelector('input[type="password"]') as HTMLInputElement
/** Whether the control takes nothing, as a browser has it for a disabled fieldset's. */
const shut = (element?: Element | null) => element?.closest('fieldset[disabled]') != null
const saveButton = () =>
    [...container.querySelectorAll('button')].find((each) => each.textContent === 'Save secret')

async function type(value: string) {
    const element = secretField()

    await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')?.set
        setter?.call(element, value)
        element.dispatchEvent(new Event('input', { bubbles: true }))
        element.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle()
}

async function press() {
    await act(async () => saveButton()?.click())
    await settle()
}

const puts = () => server.requests.filter((request) => request.method === 'PUT')

/** What can be seen: without what the page holds back. */
const visible = () => {
    const copy = container.cloneNode(true) as HTMLElement
    for (const each of copy.querySelectorAll('[hidden]')) each.remove()
    return copy.textContent ?? ''
}

/** As another tab's sign-in, or a change of role, reaches this one: on the next read. */
async function readAgainAll(key: string) {
    await act(async () => {
        await queries.invalidateQueries({ queryKey: [key] })
    })
    await settle()
}

const owner = { id: 'u-1', email: 'owner@acme.test' }
const other = { id: 'u-2', email: 'other@acme.test' }
const forbidden = 'Only owners of the organization can see or change these settings.'

describe('the shared secret of the older release route', () => {
    it('says only that it is set', async () => {
        await render()

        expect(text()).toContain('Set (version 2')
        expect(secretField().value).toBe('')
    })

    it('says that none is set', async () => {
        server.settings = saved({ secret: null })
        await render()

        expect(text()).toContain('Not set')
    })

    it('saves it for the organization and person the page opened with, and keeps it no longer', async () => {
        await render()

        await type(SECRET)
        await press()

        expect(puts()).toEqual([
            {
                method: 'PUT',
                url: '/api/v1/legacy-release/secret',
                headers: expect.objectContaining({
                    'x-grant-organization': 'o-1',
                    'x-grant-viewer': 'u-1'
                }),
                body: { value: SECRET }
            }
        ])
        expect(secretField().value).toBe('')
        expect(text()).toContain('Saved.')
        expect(container.innerHTML).not.toContain(SECRET)
    })

    it('takes nothing while it saves', async () => {
        let release = () => {}
        server.held = new Promise((resolve) => {
            release = resolve
        })
        await render()

        await type(SECRET)
        await press()

        expect(shut(secretField())).toBe(true)
        expect(shut(saveButton())).toBe(true)

        release()
        await settle()

        expect(shut(secretField())).toBe(false)
        expect(text()).toContain('Saved.')
    })

    it('keeps what was typed when the sign-in is too old, and links to sign in again', async () => {
        server.secret = problem(403, 'auth.step_up_required', 'Sign in again, then save it again.')
        await render()

        await type(SECRET)
        await press()

        expect(alerts()[0]).toContain('Sign in again, then save it again.')
        expect(container.querySelector('a[href="/login"]')?.textContent).toBe('Sign in again')
        expect(secretField().value).toBe(SECRET)
    })

    it('says in the alert what is wrong with a secret the server refused', async () => {
        server.secret = problem(422, 'validation.failed', 'Fix what errors lists and save again.', {
            errors: [{ pointer: '/value', message: 'At least 32 characters' }]
        })
        await render()

        await type('short')
        await press()

        expect(container.querySelector('[role="alert"] li')?.textContent).toBe('At least 32 characters')
        expect(text()).not.toContain('Saved.')
    })

    it('drops what was typed when someone else signs in', async () => {
        await render()
        await type(SECRET)

        // As after signing in as another person in another tab.
        server.user = { id: 'u-2', email: 'other@acme.test' }
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()

        expect(alerts()[0]).toContain('other@acme.test signed in since this page opened')
        expect(secretField().value).toBe('')
        expect(shut(saveButton())).toBe(true)
    })

    it.each([
        [403, 'auth.forbidden', 'Only owners of the organization can see or change these settings.'],
        [404, 'not_found', 'This Grant does not run the older release route for this organization.']
    ])('shows only why on a %d', async (status, code, detail) => {
        server.settings = problem(status, code, detail)
        await render()

        expect(alerts()).toContain(detail)
        expect(container.querySelector('input')).toBeNull()
    })

    it.each([403, 404])('shows only why on a %d, though it was read before', async (status) => {
        await render()
        server.settings = problem(status, 'x', forbidden)

        await readAgainAll('older-release-route')

        expect(alerts()).toContain(forbidden)
        expect(text()).not.toContain('Set (version')
        expect(container.querySelector('input')).toBeNull()
    })

    it('hides what one person read from the next who signs in, and keeps it for the first', async () => {
        await render()
        expect(visible()).toContain('Set (version 2')

        server.user = other
        await readAgainAll('me')

        expect(visible()).not.toContain('Set (version')
        expect(alerts()[0]).toContain('other@acme.test signed in since this page opened')

        server.user = owner
        await readAgainAll('me')

        expect(visible()).toContain('Set (version 2')
    })
})

describe('the link on the home page', () => {
    const link = () => container.querySelector('a[href="/older-release-route"]')
    const asked = () => server.requests.filter((request) => request.url === '/api/v1/legacy-release')

    it('is there for whom the server gives the settings, asked for the organization shown', async () => {
        await render('/')

        expect(link()?.textContent).toBe('Older release route')
        expect(asked()[0]?.headers).toMatchObject({ 'x-grant-organization': 'o-1', 'x-grant-viewer': 'u-1' })
    })

    it('is not left from the owner for another who signs in, who is asked about anew', async () => {
        await render('/')
        // An admin, who manages the organization and is no owner.
        server.user = other
        server.settings = problem(403, 'auth.forbidden', forbidden)

        await readAgainAll('me')

        expect(link()).toBeNull()
        expect(alerts()).toEqual([])
    })

    it.each([403, 404])('goes when the server answers %d later', async (status) => {
        await render('/')
        server.settings = problem(status, 'x', 'No.')

        await readAgainAll('older-release-route')

        expect(link()).toBeNull()
        expect(alerts()).toEqual([])
    })

    it.each([403, 404])('is not there when the server answers %d, and says nothing', async (status) => {
        server.settings = problem(status, 'x', 'No.')
        await render('/')

        expect(link()).toBeNull()
        expect(alerts()).toEqual([])
    })

    it('says what went wrong with any other refusal', async () => {
        server.settings = problem(400, 'x', 'The settings could not be asked for.')
        await render('/')

        expect(link()).toBeNull()
        expect(alerts()).toEqual(['The settings could not be asked for.'])
    })

    it('is not asked for by someone who manages no organization', async () => {
        server.permissions = ['token.manage']
        await render('/')

        expect(asked()).toEqual([])
        expect(link()).toBeNull()
    })
})
