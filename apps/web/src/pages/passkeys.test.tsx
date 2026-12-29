// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The passkeys page, with the real router and queries against a scripted server that answers as the
// sign-in routes do (12 §6).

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
import { ApiError } from '../api.ts'
import { chooseLocale } from '../i18n.ts'
import { createQueryClient } from '../query-client.ts'
import { parsePlainSearch, stringifyPlainSearch } from '../search-params.ts'
import { readLoginSearch } from './login.tsx'
import { Passkeys } from './passkeys.tsx'

const passkey = vi.hoisted(() => ({
    signIn: vi.fn(async () => {}),
    register: vi.fn(async (_api: unknown, _name: string) => {})
}))

vi.mock('../passkey.ts', () => ({
    passkeyName: () => 'Chrome on Linux',
    registerPasskey: passkey.register,
    signInWithPasskey: passkey.signIn
}))

const laptop = { id: 'pk-1', name: 'Laptop', createdAt: '2026-12-01T10:00:00.000Z' }
const phone = { id: 'pk-2', name: null, createdAt: '2026-12-02T10:00:00.000Z' }

const server = {
    signedIn: true,
    userId: 'u-1',
    /** Held back from the next read of who is signed in, once. */
    me: undefined as Promise<Response> | undefined,
    /** Whom each removal was sent for. */
    viewers: [] as Array<string | undefined>,
    passkeys: true,
    held: [] as Array<typeof laptop | typeof phone>,
    /** What the next removal is refused with, once. */
    refusal: null as { code: string; message: string } | null,
    removed: [] as string[]
}

function respond(url: string, init: RequestInit = {}) {
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

    if (url === '/api/v1/meta') {
        return json(200, { version: 't', auth: { providers: [], passkey: server.passkeys } })
    }
    if (url === '/api/v1/me') {
        const held = server.me
        server.me = undefined
        if (held) return held

        return server.signedIn
            ? json(200, {
                  user: {
                      id: server.userId,
                      email: server.userId === 'u-1' ? 'alice@acme.test' : 'other@acme.test'
                  },
                  organizations: []
              })
            : json(401, { code: 'unauthenticated', detail: 'Sign in.' })
    }
    if (url === '/api/auth/passkey/list-user-passkeys') return json(200, server.held)
    if (url === '/api/auth/passkey/delete-passkey') {
        server.viewers.push((init.headers as Record<string, string>)['x-grant-viewer'])
        if (server.viewers.at(-1) !== server.userId) {
            return json(409, { code: 'auth.session_changed', message: 'Another account is signed in now.' })
        }
        const refused = server.refusal
        server.refusal = null
        if (refused) return json(403, refused)

        const { id } = JSON.parse(init.body as string) as { id: string }
        server.removed.push(id)
        server.held = server.held.filter((each) => each.id !== id)
        return json(200, { status: true })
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

async function render() {
    const rootRoute = createRootRoute()
    const router = createRouter({
        parseSearch: parsePlainSearch,
        stringifySearch: stringifyPlainSearch,
        routeTree: rootRoute.addChildren([
            createRoute({ getParentRoute: () => rootRoute, path: '/', component: () => 'home' }),
            createRoute({ getParentRoute: () => rootRoute, path: '/login', component: () => 'login' }),
            createRoute({ getParentRoute: () => rootRoute, path: '/account/passkeys', component: Passkeys })
        ]),
        history: createMemoryHistory({ initialEntries: ['/account/passkeys'] })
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

const button = (label: string) =>
    [...container.querySelectorAll('button')].find((each) => each.textContent === label)

async function press(label: string) {
    const target = button(label)
    if (!target) throw new Error(`No button "${label}" in: ${container.textContent}`)

    await act(async () => target.click())
    await settle()
}

beforeEach(() => {
    queries = createQueryClient()
    Object.assign(server, { signedIn: true, passkeys: true, held: [laptop], refusal: null, removed: [] })
    Object.assign(server, { userId: 'u-1', me: undefined, viewers: [] })
    passkey.signIn.mockClear()
    passkey.register.mockReset()
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => respond(url, init))
    vi.stubGlobal('isSecureContext', true)
    vi.stubGlobal(
        'confirm',
        vi.fn(() => true)
    )
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
})

afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    await chooseLocale('en', false)
    vi.unstubAllGlobals()
})

describe('the passkeys page', () => {
    it('adds a passkey under a name that says where it was made, and lists it', async () => {
        passkey.register.mockImplementationOnce(async () => {
            server.held = [laptop, phone]
        })
        await render()

        await press('Add a passkey')

        expect(passkey.register).toHaveBeenCalledWith(expect.anything(), 'Chrome on Linux')
        expect(container.textContent).toContain('Laptop')
        expect(container.textContent).toContain('Unnamed passkey')
    })

    it('removes one only when confirmed, warning that the last one confirms changes', async () => {
        await render()
        vi.mocked(window.confirm).mockReturnValueOnce(false)

        await press('Remove Laptop')
        expect(server.removed).toEqual([])
        expect(window.confirm).toHaveBeenLastCalledWith(expect.stringContaining('your only one'))

        await press('Remove Laptop')
        expect(server.removed).toEqual(['pk-1'])
        expect(container.textContent).toContain('You have no passkey yet.')
    })

    it('asks for a passkey where the server does, then does what was asked', async () => {
        server.held = [laptop, phone]
        server.refusal = {
            code: 'auth.step_up_required',
            message: 'Confirm with your passkey, then try again.'
        }
        await render()
        await press('Remove Laptop')
        expect(container.textContent).toContain('Confirm with your passkey, then try again.')
        // A provider sign-in does not confirm this.
        expect(container.querySelector('a[href="/login"]')).toBeNull()

        await press('Confirm with your passkey')

        expect(passkey.signIn).toHaveBeenCalledOnce()
        expect(server.removed).toEqual(['pk-1'])
    })

    it('changes nothing else while a passkey is asked for', async () => {
        server.held = [laptop, phone]
        server.refusal = { code: 'auth.step_up_required', message: 'Confirm with your passkey.' }
        await render()
        await press('Remove Laptop')
        let answer = () => {}
        passkey.signIn.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    answer = resolve
                })
        )

        await press('Confirm with your passkey')

        expect(button('Add a passkey')?.disabled).toBe(true)
        expect(button('Remove Laptop')?.disabled).toBe(true)
        await act(async () => answer())
        await settle()
        expect(server.removed).toEqual(['pk-1'])
        expect(button('Add a passkey')?.disabled).toBe(false)
    })

    const needsConfirmation = { code: 'auth.step_up_required', message: 'Confirm with your passkey.' }
    const refetchMe = async () => {
        await act(async () => queries.refetchQueries({ queryKey: ['me'] }))
        await settle()
    }

    it('sends each change for the person on the page, and again after confirming', async () => {
        server.refusal = needsConfirmation
        await render()
        await press('Remove Laptop')

        await press('Confirm with your passkey')

        expect(server.viewers).toEqual(['u-1', 'u-1'])
    })

    it('drops what one person was refused once another is signed in', async () => {
        server.refusal = needsConfirmation
        await render()
        await press('Remove Laptop')
        expect(button('Confirm with your passkey')).toBeDefined()

        server.userId = 'u-2'
        await refetchMe()
        expect(button('Confirm with your passkey')).toBeUndefined()
        expect(container.textContent).not.toContain('Confirm with your passkey.')

        // Nor does it come back with the person it was for.
        server.userId = 'u-1'
        await refetchMe()
        expect(button('Confirm with your passkey')).toBeUndefined()
        expect(server.removed).toEqual([])
    })

    it('removes nothing once another is signed in, says why and shows their passkeys', async () => {
        await render()
        server.userId = 'u-2'
        server.held = [laptop, phone]

        await press('Remove Laptop')

        expect(server.viewers).toEqual(['u-1'])
        expect(server.removed).toEqual([])
        expect(container.textContent).toContain('Another account is signed in now.')
        expect(container.textContent).toContain('Unnamed passkey')
        expect(queries.getQueryData<{ user: { id: string } }>(['me'])?.user.id).toBe('u-2')
        expect(container.textContent).toContain('Signed in as other@acme.test.')
    })

    it('asks for a new press to add one after confirming, as browsers give a prompt only to a press', async () => {
        passkey.register.mockRejectedValueOnce(
            new ApiError(403, 'auth.step_up_required', 'Confirm with your passkey.')
        )
        await render()
        await press('Add a passkey')

        await press('Confirm with your passkey')

        expect(passkey.register).toHaveBeenCalledOnce()
        expect(container.textContent).toContain('Confirmed. Press Add a passkey again.')
        expect(button('Confirm with your passkey')).toBeUndefined()
        await press('Add a passkey')
        expect(passkey.register).toHaveBeenCalledTimes(2)
        expect(container.textContent).not.toContain('Confirmed.')
    })

    it('asks afresh who is signed in, not joining a read that left with the old cookie', async () => {
        server.refusal = needsConfirmation
        await render()
        await press('Remove Laptop')
        let late = (_answer: Response) => {}
        server.me = new Promise<Response>((resolve) => {
            late = resolve
        })
        // As a refetch on focus does when the passkey prompt closes.
        passkey.signIn.mockImplementationOnce(async () => {
            void queries.refetchQueries({ queryKey: ['me'] })
        })

        await press('Confirm with your passkey')
        await act(async () => late(new Response('{}', { status: 401 })))
        await settle()

        expect(server.removed).toEqual(['pk-1'])
    })

    it('sends nothing, and goes to sign in, when no one is signed in after confirming', async () => {
        server.refusal = needsConfirmation
        const router = await render()
        await press('Remove Laptop')
        passkey.signIn.mockImplementationOnce(async () => {
            server.signedIn = false
        })

        await press('Confirm with your passkey')

        expect(server.removed).toEqual([])
        expect(router.state.location.pathname).toBe('/login')
    })

    it('says why none can be added where browsers allow no passkey, as the setup page does', async () => {
        vi.stubGlobal('isSecureContext', false)
        await render()

        expect(container.textContent).toContain('Passkeys need https (or localhost)')
        expect(button('Add a passkey')).toBeUndefined()
        expect(container.textContent).toContain('Laptop')
    })

    it('sends a person with no passkey and an old sign-in to sign in again, and back here', async () => {
        server.held = []
        passkey.register.mockRejectedValueOnce(new ApiError(403, 'SESSION_NOT_FRESH', 'Session is not fresh'))
        await render()

        await press('Add a passkey')

        expect(container.textContent).toContain('needs a sign-in from the last 5 minutes')
        const link = container.querySelector('a[href^="/login"]')?.getAttribute('href') as string
        const { next } = Object.fromEntries(new URL(link, 'https://grant.test').searchParams)
        expect(readLoginSearch({ next })).toEqual({ next: '/account/passkeys' })
        expect(readLoginSearch({ next: '/account/passkeys/../../tokens' })).toEqual({})
    })

    it('says what turns passkeys on where they are off', async () => {
        server.passkeys = false
        await render()

        expect(container.textContent).toContain('GRANT_AUTH_PASSKEY=false')
        expect(button('Add a passkey')).toBeUndefined()
    })

    it('sends someone signed out to sign in', async () => {
        server.signedIn = false
        const router = await render()

        expect(router.state.location.pathname).toBe('/login')
    })
})

describe('the passkeys page in Thai', () => {
    it('says that passkeys are off', async () => {
        await chooseLocale('th')
        server.passkeys = false

        await render()

        expect(container.querySelector('h1')?.textContent).toBe('Passkey')
        expect(container.textContent).toContain('เซิร์ฟเวอร์นี้ปิด Passkey อยู่')
    })

    it('re-translates the confirmation notice after a language switch', async () => {
        await chooseLocale('en', false)
        passkey.register.mockRejectedValueOnce(new ApiError(403, 'auth.step_up_required', 'Confirm'))
        await render()
        await press('Add a passkey')
        await press('Confirm with your passkey')

        expect(container.querySelector('[role="status"]')?.textContent).toContain('Confirmed')

        await chooseLocale('th')
        await settle()
        expect(container.querySelector('[role="status"]')?.textContent).toContain('ยืนยันแล้ว')
    })
})
