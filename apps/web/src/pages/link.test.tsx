// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The confirm page of a chat link, with the real router and queries against a scripted server that answers
// as the link and run routes do.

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
import type { LinkView } from '../api.ts'
import { createQueryClient } from '../query-client.ts'
import { parsePlainSearch, stringifyPlainSearch } from '../search-params.ts'
import { ConfirmLink } from './link.tsx'
import { Login, readLoginSearch } from './login.tsx'

const passkey = vi.hoisted(() => ({ signIn: vi.fn(async () => {}) }))

vi.mock('../passkey.ts', () => ({ signInWithPasskey: passkey.signIn }))

const TOKEN = 'eyJ2Ijox.c2lnbmF0dXJl'

const view = (patch: Partial<LinkView> = {}): LinkView => ({
    link: { id: '0193d1f2-0000-7000-8000-00000000000a', expiresAt: '2026-12-11T10:00:00.000Z' },
    organizationId: 'o-1',
    requester: { id: 'u-1', name: 'Alice', email: 'alice@acme.test' },
    project: { id: 'p-1', slug: 'web', name: 'Web' },
    release: { id: 'r-1', tag: 'v1.2.0', version: '1.2.0', type: 'web', status: 'ready', revision: 3 },
    pressedRevision: 3,
    configRevisionId: 'c-1',
    action: { id: 'ship', label: 'Ship', style: 'primary' },
    environment: { id: 'production', name: 'Production', protected: true },
    outdated: null,
    ...patch
})

type Answer = { status: number; body: Record<string, unknown> }

const problem = (status: number, code: string, detail: string, more: object = {}): Answer => ({
    status,
    body: { code, detail, ...more }
})
const created: Answer = {
    status: 201,
    body: { run: { id: 'run-1', number: 7, status: 'queued', version: 1 } }
}

const server = {
    link: { status: 200, body: view() as unknown as Record<string, unknown> } as Answer,
    /** What each `POST /runs` answers, in turn; the last one stays. */
    runs: [created] as Answer[],
    requests: [] as Array<{ method: string; url: string; headers: Record<string, string>; body: unknown }>
}

const posts = () => server.requests.filter((request) => request.url === '/api/v1/runs')

function respond(url: string, init: RequestInit = {}) {
    const method = init.method ?? 'GET'

    server.requests.push({
        method,
        url,
        headers: Object.fromEntries(
            Object.entries((init.headers ?? {}) as Record<string, string>).map(([name, value]) => [
                name.toLowerCase(),
                value
            ])
        ),
        body: init.body === undefined ? undefined : JSON.parse(init.body as string)
    })

    const json = ({ status, body }: Answer) => new Response(JSON.stringify(body), { status })

    if (url === `/api/v1/links/${TOKEN}`) return json(server.link)
    if (url === '/api/v1/runs')
        return json((server.runs.length > 1 ? server.runs.shift() : server.runs[0]) as Answer)
    if (url === '/api/v1/me')
        return json({
            status: 200,
            body: {
                user: { id: 'u-1', email: 'alice@acme.test', name: 'Alice' },
                organizations: [
                    { id: 'o-1', name: 'Acme', slug: 'acme' },
                    { id: 'o-2', name: 'Other', slug: 'other' }
                ],
                permissions: []
            }
        })
    if (url === '/api/v1/me/active-org') {
        server.link = { status: 200, body: view() as unknown as Record<string, unknown> }
        return json({ status: 200, body: { activeOrganizationId: 'o-1' } })
    }
    if (url === '/api/v1/meta')
        return json({
            status: 200,
            body: { version: 'test', auth: { providers: [{ id: 'oidc', name: 'Acme SSO' }], passkey: true } }
        })
    if (url === '/api/auth/sign-in/social') return json({ status: 200, body: { url: '#provider' } })
    if (url === '/api/auth/sign-out') return json({ status: 200, body: {} })

    return json(problem(404, 'not_found', `no ${url}`))
}

let container: HTMLDivElement
let root: Root

async function settle() {
    for (let round = 0; round < 10; round += 1) {
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 5))
        })
    }
}

async function render(path = `/l/${TOKEN}`) {
    const rootRoute = createRootRoute()
    const router = createRouter({
        parseSearch: parsePlainSearch,
        stringifySearch: stringifyPlainSearch,
        routeTree: rootRoute.addChildren([
            createRoute({ getParentRoute: () => rootRoute, path: '/', component: () => 'home' }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/login',
                validateSearch: readLoginSearch,
                component: Login
            }),
            createRoute({ getParentRoute: () => rootRoute, path: '/l/$token', component: ConfirmLink }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/projects/$project/releases/$releaseId',
                component: () => 'release'
            })
        ]),
        history: createMemoryHistory({ initialEntries: [path] })
    })
    const queries = createQueryClient({ retryDelay: 0 })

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
    [...container.querySelectorAll('button')].find((element) => element.textContent === label)

async function press(label: string) {
    const target = button(label)

    if (!target) throw new Error(`No button "${label}" in: ${container.textContent}`)
    await act(async () => target.click())
    await settle()
}

async function type(selector: string, value: string) {
    const field = container.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement
    const prototype =
        field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype

    await act(async () => {
        Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(field, value)
        field.dispatchEvent(new Event('input', { bubbles: true }))
    })
}

beforeEach(() => {
    server.link = { status: 200, body: view() as unknown as Record<string, unknown> }
    server.runs = [created]
    server.requests = []
    passkey.signIn.mockClear()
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

describe('confirming a chat link', () => {
    it('shows what will run and who asks, and posts nothing until the person confirms', async () => {
        await render()

        for (const shown of ['Ship', 'Production', 'protected', 'v1.2.0', 'Web', 'alice@acme.test']) {
            expect(container.textContent).toContain(shown)
        }
        expect(server.requests.filter((request) => request.method !== 'GET')).toEqual([])
    })

    it('starts the run it showed, once per person and link, as the person it named', async () => {
        await render()
        await press('Run Ship')

        expect(posts()).toEqual([
            {
                method: 'POST',
                url: '/api/v1/runs',
                headers: expect.objectContaining({
                    'idempotency-key': view().link.id,
                    'x-grant-confirm': 'yes',
                    'x-grant-organization': 'o-1',
                    'x-grant-viewer': 'u-1'
                }),
                body: {
                    releaseId: 'r-1',
                    releaseRevision: 3,
                    actionId: 'ship',
                    environmentId: 'production',
                    rev: 'c-1'
                }
            }
        ])
        expect(container.textContent).toContain('Run #7 was created. Status: queued.')
        expect(button('Run Ship')).toBeUndefined()
        expect(container.querySelector('a[href="/projects/web/releases/r-1"]')).not.toBeNull()
    })

    it('offers no confirm for a card that is out of date', async () => {
        server.link = {
            status: 200,
            body: view({ outdated: 'release_changed', pressedRevision: 2 }) as unknown as Record<
                string,
                unknown
            >
        }
        await render()

        expect(container.textContent).toContain('out of date')
        expect(button('Run Ship')).toBeUndefined()
        expect(container.querySelector('a[href="/projects/web/releases/r-1"]')).not.toBeNull()
    })

    it('asks for the words a typed confirmation expects, and sends them as the server asked', async () => {
        server.runs = [
            problem(428, 'run.confirm_required', 'Confirm by typing the value shown.', {
                expected: 'Prodüktion',
                headerValue: '"Prod\\u00fcktion"',
                warnings: [{ ruleId: 'late', reason: 'It is late on a Friday.' }]
            }),
            created
        ]
        await render()
        await press('Run Ship')

        expect(container.textContent).toContain('It is late on a Friday.')
        expect(button('Run Ship')?.disabled).toBe(true)
        await type('input[name="confirm"]', 'Produktion')
        expect(button('Run Ship')?.disabled).toBe(true)
        await type('input[name="confirm"]', 'Prodüktion')
        await press('Run Ship')

        expect(posts()[1]?.headers['x-grant-confirm']).toBe('"Prod\\u00fcktion"')
        expect(container.textContent).toContain('Run #7')
    })

    it('sends a reason, and says when one is required', async () => {
        server.runs = [
            problem(422, 'validation.failed', 'Enter a reason of at least 10 characters.'),
            created
        ]
        await render()
        await press('Run Ship')

        expect(container.textContent).toContain('Enter a reason of at least 10 characters.')
        await type('textarea[name="reason"]', '  Hotfix for the checkout page  ')
        await press('Run Ship')

        expect(posts()[1]?.body).toMatchObject({ reason: 'Hotfix for the checkout page' })
        // The same link and so the same key: nothing was stored by the refusal.
        expect(posts()[1]?.headers['idempotency-key']).toBe(view().link.id)
    })

    it('keeps the key over a retry whose first answer was lost', async () => {
        server.runs = [
            problem(503, 'run.write_unconfirmed', 'The run may already exist. Try again.'),
            created
        ]
        await render()
        await press('Run Ship')
        await press('Run Ship')

        expect(posts().map((request) => request.headers['idempotency-key'])).toEqual([
            view().link.id,
            view().link.id
        ])
        expect(container.textContent).toContain('Run #7')
    })

    it.each<[string, Answer, string]>([
        [
            'another run holds the lock',
            problem(409, 'run.lock_conflict', 'Check the other run’s current status.', {
                holder: { id: 'run-0', number: 4, status: 'running' }
            }),
            'Run #4 holds it'
        ],
        [
            'the link already asked for a run',
            problem(422, 'idempotency.mismatch', 'Retry the original request unchanged.'),
            'This link already asked for a run'
        ],
        [
            'the role does not allow it',
            problem(403, 'run.not_in_run_list', 'Ask a project admin.'),
            'Ask a project admin.'
        ],
        [
            // The page had sent its yes, so nothing changed: the server never saw it.
            'the confirmation did not reach the server',
            problem(428, 'run.confirm_required', 'Confirm the action and send X-Grant-Confirm: yes.'),
            'Grant did not get the confirmation. Press Run Ship again.'
        ]
    ])('says when %s', async (_, answer, shown) => {
        server.runs = [answer]
        await render()
        await press('Run Ship')

        expect(container.textContent).toContain(shown)
    })

    it('reads the link again when the release moved between showing and confirming', async () => {
        server.runs = [problem(409, 'run.stale_revision', 'Reload the release.')]
        await render()
        server.link = {
            status: 200,
            body: view({ outdated: 'release_changed' }) as unknown as Record<string, unknown>
        }
        await press('Run Ship')

        expect(container.textContent).toContain('out of date')
        expect(button('Run Ship')).toBeUndefined()
    })

    it('has the person sign in again for a step-up, and brings them back', async () => {
        server.runs = [
            problem(403, 'auth.step_up_required', 'Sign in again, then retry with the same idempotency key.')
        ]
        const router = await render()

        await press('Run Ship')

        // The page's own button comes back to the link: no other way to sign in stands beside it.
        expect(container.querySelector('a[href="/login"]')).toBeNull()
        expect(container.textContent).toContain('needs a recent sign-in')
        expect(container.textContent).not.toContain('idempotency key')
        await press('Sign in again')

        expect(server.requests.some((request) => request.url === '/api/auth/sign-out')).toBe(true)
        expect(router.state.location.pathname).toBe('/login')
        expect(router.state.location.search).toEqual({ next: `/l/${TOKEN}` })
    })

    it('switches to the link’s organization when the person works in another', async () => {
        server.link = problem(
            409,
            'auth.organization_changed',
            'This link belongs to another organization.',
            {
                organizationId: 'o-1'
            }
        )
        await render()
        await press('Switch to Acme')

        expect(server.requests.find((request) => request.url === '/api/v1/me/active-org')?.body).toEqual({
            organizationId: 'o-1'
        })
        expect(button('Run Ship')).toBeDefined()
    })

    // The protection was lifted, or the warning passed, between the question and the answer.
    it('goes back to a plain confirm when typing is no longer asked for', async () => {
        server.runs = [
            problem(428, 'run.confirm_required', 'Confirm by typing the value shown.', {
                expected: 'Production',
                headerValue: '"Production"'
            }),
            problem(428, 'run.confirm_required', 'Confirm the action and send X-Grant-Confirm: yes.'),
            created
        ]
        await render()
        await press('Run Ship')
        await type('input[name="confirm"]', 'Production')
        await press('Run Ship')

        expect(container.querySelector('input[name="confirm"]')).toBeNull()
        expect(container.textContent).toContain('has changed. Press Run Ship again.')
        expect(container.textContent).not.toContain('X-Grant-Confirm: yes')
        await press('Run Ship')

        expect(posts()[2]?.headers['x-grant-confirm']).toBe('yes')
        expect(container.textContent).toContain('Run #7')
    })

    it('keeps the spaces of the words to type', async () => {
        server.runs = [
            problem(428, 'run.confirm_required', 'Confirm by typing the value shown.', {
                expected: 'Prod  EU',
                headerValue: '"Prod  EU"'
            })
        ]
        await render()
        await press('Run Ship')

        const shown = container.querySelector('label strong') as HTMLElement

        expect(shown.textContent).toBe('Prod  EU')
        expect(shown.className).toContain('whitespace-pre-wrap')
    })

    // Another tab signed out, or changed organization: the page read before must not stay.
    it('goes to sign-in when the session ended since the page was read', async () => {
        server.runs = [problem(401, 'auth.unauthenticated', 'Sign in to continue.')]
        const router = await render()

        server.link = problem(401, 'auth.unauthenticated', 'Sign in to continue.')
        await press('Run Ship')

        expect(router.state.location.pathname).toBe('/login')
        expect(router.state.location.search).toEqual({ next: `/l/${TOKEN}` })
    })

    it('offers the switch when the organization changed since the page was read', async () => {
        server.runs = [problem(409, 'auth.organization_changed', 'This session no longer works there.')]
        await render()
        server.link = problem(409, 'auth.organization_changed', 'This link belongs to another one.', {
            organizationId: 'o-2'
        })
        await press('Run Ship')

        expect(button('Run Ship')).toBeUndefined()
        expect(button('Switch to Other')).toBeDefined()
    })

    it('says what is wrong with a link that does not open', async () => {
        server.link = problem(410, 'link.expired', 'This link has ended. Press the button on the card again.')
        await render()

        expect(container.textContent).toContain('This link has ended.')
        expect(button('Run Ship')).toBeUndefined()
    })
})

describe('signing in from a link', () => {
    it('goes to sign-in without a session, and returns to the link', async () => {
        server.link = problem(401, 'auth.required', 'Sign in to continue.')
        const router = await render()

        expect(router.state.location.pathname).toBe('/login')
        server.link = { status: 200, body: view() as unknown as Record<string, unknown> }
        await press('Sign in with a passkey')

        expect(router.state.location.pathname).toBe(`/l/${TOKEN}`)
        expect(container.textContent).toContain('Ship')
    })

    it('has a provider come back to the link, on success and on failure', async () => {
        await render(`/login?next=${encodeURIComponent(`/l/${TOKEN}`)}`)
        await press('Continue with Acme SSO')

        expect(server.requests.find((request) => request.url === '/api/auth/sign-in/social')?.body).toEqual({
            provider: 'oidc',
            callbackURL: `/l/${TOKEN}`,
            errorCallbackURL: `/login?next=${encodeURIComponent(`/l/${TOKEN}`)}`
        })
    })

    // Only a link's own page is returned to: the address bar is anyone's to write.
    it.each(['https://evil.example/l/a.b', '//evil.example', '/projects', '/l/a.b/../../x', '/l/'])(
        'does not follow %s after signing in',
        async (next) => {
            const router = await render(`/login?next=${encodeURIComponent(next)}`)

            await press('Sign in with a passkey')

            expect(router.state.location.pathname).toBe('/')
        }
    )
})
