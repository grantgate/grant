// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The palette body is a chunk: opening the palette is what first asks for it.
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
import { Frame } from './shell.tsx'
import { Page } from './ui.tsx'

const loaded = vi.hoisted(() => vi.fn())

vi.mock('./palette.tsx', () => {
    loaded()

    return { CommandPalette: () => <dialog className="palette">Mocked</dialog> }
})

const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

let container: HTMLDivElement
let root: Root

async function settle() {
    for (let round = 0; round < 12; round += 1) {
        await act(() => new Promise((resolve) => setTimeout(resolve, 5)))
    }
}

async function render() {
    const rootRoute = createRootRoute({ component: Frame })
    const tree = rootRoute.addChildren([
        createRoute({
            getParentRoute: () => rootRoute,
            path: '/projects',
            component: () => <Page title="Projects">Projects</Page>
        })
    ])
    const router = createRouter({
        routeTree: tree,
        history: createMemoryHistory({ initialEntries: ['/projects'] })
    })
    await act(async () =>
        root.render(
            <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
                <RouterProvider router={router} />
            </QueryClientProvider>
        )
    )
    await settle()
}

beforeEach(() => {
    loaded.mockClear()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('fetch', async (url: string) => {
        if (url === '/api/v1/meta') return json(200, { auth: { passkey: false, providers: [] } })
        if (url === '/api/v1/me') {
            return json(200, {
                user: { id: 'u-1', email: 'alice@acme.test', name: 'Alice' },
                organizations: [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
                workingOrganizationId: 'o-1',
                permissions: ['token.manage']
            })
        }
        if (url.startsWith('/api/v1/projects?')) return json(200, { items: [], nextCursor: null })
        return json(404, { code: 'not_found', detail: 'Nothing.' })
    })
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
})

afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
})

describe('the palette chunk', () => {
    it('is asked for on the first opening, and not with the frame', async () => {
        await render()
        expect(loaded).not.toHaveBeenCalled()

        await act(async () => {
            document.body.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true })
            )
        })
        await settle()

        expect(loaded).toHaveBeenCalled()
    })

    it('takes only Ctrl or Cmd K without Alt or Shift', async () => {
        await render()
        for (const init of [
            { key: 'k', ctrlKey: true, shiftKey: true },
            { key: 'k', ctrlKey: true, altKey: true },
            { key: 'K', ctrlKey: true, shiftKey: true }
        ]) {
            const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true })
            await act(async () => document.body.dispatchEvent(event))
            expect(event.defaultPrevented).toBe(false)
        }
        expect(loaded).not.toHaveBeenCalled()
    })
})
