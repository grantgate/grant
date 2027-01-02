// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The confirm page of a chat link, with the real router and queries against a scripted server that answers
// as the link and run routes do.

import { RUNNABLE_INPUT_TYPES } from '@grantgate/config-model'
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
import { chooseLocale } from '../i18n.ts'
import { createQueryClient } from '../query-client.ts'
import { parsePlainSearch, stringifyPlainSearch } from '../search-params.ts'
import { ConfirmLink } from './link.tsx'
import { DRAWN } from './link-inputs.tsx'
import { Login, readLoginSearch } from './login.tsx'

const passkey = vi.hoisted(() => ({ signIn: vi.fn(async () => {}) }))

vi.mock('../passkey.ts', () => ({ signInWithPasskey: passkey.signIn }))

const TOKEN = 'eyJ2Ijox.c2lnbmF0dXJl'
const OTHER = 'eyJ2Ijoy.b3RoZXI'

const view = (patch: Partial<LinkView> = {}): LinkView => ({
    link: { id: '0193d1f2-0000-7000-8000-00000000000a', expiresAt: '2026-12-11T10:00:00.000Z' },
    organizationId: 'o-1',
    requester: { id: 'u-1', name: 'Alice', email: 'alice@acme.test' },
    project: { id: 'p-1', slug: 'web', name: 'Web' },
    release: { id: 'r-1', tag: 'v1.2.0', version: '1.2.0', type: 'web', status: 'ready', revision: 3 },
    pressedRevision: 3,
    configRevisionId: 'c-1',
    action: { id: 'ship', label: 'Ship', style: 'primary', inputs: [] },
    environment: { id: 'production', name: 'Production', protected: true, color: 'orange' },
    outdated: null,
    ...patch
})

type Answer = { status: number; body: Record<string, unknown>; headers?: Record<string, string> }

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
    runs: [created] as Array<Answer | Promise<Answer>>,
    meFails: false,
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

    const json = ({ status, body, headers }: Answer) =>
        new Response(JSON.stringify(body), { status, headers })

    if (url.startsWith('/api/v1/links/')) return json(server.link)
    if (url === '/api/v1/runs') {
        const next = (server.runs.length > 1 ? server.runs.shift() : server.runs[0]) as
            | Answer
            | Promise<Answer>
        return next instanceof Promise ? next.then(json) : json(next)
    }
    if (url === '/api/v1/me' && server.meFails) return json(problem(500, 'internal', 'No.'))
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
let queries: ReturnType<typeof createQueryClient>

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
    server.meFails = false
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

afterEach(async () => {
    act(() => root.unmount())
    container.remove()
    await chooseLocale('en', false)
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
        // Nothing here reads the run again, so no state of it is said.
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Run #7 was created.')
        expect(container.textContent).not.toMatch(/queued/i)
        expect(button('Run Ship')).toBeUndefined()
        expect(container.querySelector('a[href="/projects/web/releases/r-1"]')).not.toBeNull()
    })

    it('says of a run that had to be approved that it did, which stays so', async () => {
        server.runs = [
            { status: 201, body: { run: { id: 'run-1', number: 7, status: 'awaiting_approval' } } }
        ]
        await render()
        await press('Run Ship')

        expect(container.querySelector('[role="status"]')?.textContent).toBe(
            'Run #7 was created. It needed an approval before it could run.'
        )
        expect(container.textContent).not.toMatch(/awaiting/i)
    })

    it('heads the page with what was pressed, in the colour of the environment', async () => {
        await render()

        expect(container.querySelectorAll('main')).toHaveLength(1)
        // It can be given the focus on arrival.
        expect(container.querySelector('main')?.getAttribute('tabindex')).toBe('-1')
        expect(container.querySelector('h1')?.textContent).toBe('Ship v1.2.0')
        const head = container.querySelector('header')
        expect(head?.dataset.place).toBe('orange')
        // Not the plain head, which has no field of a colour.
        expect(head?.className).toBe('request')
        expect(head?.textContent).toContain('Confirm in Grant')
        expect(head?.textContent).toContain('Production')
    })

    it('has a plain head where the press can no longer be made', async () => {
        server.link = {
            status: 200,
            body: view({ outdated: 'action_unavailable', action: null }) as unknown as Record<string, unknown>
        }
        await render()

        expect(container.querySelector('h1')?.textContent).toBe('Confirm in Grant')
        expect(container.querySelector('header')?.dataset.place).toBeUndefined()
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
        await press('Check what became of it')

        expect(posts().map((request) => request.headers['idempotency-key'])).toEqual([
            view().link.id,
            view().link.id
        ])
        expect(container.textContent).toContain('Your press started run #7.')
    })

    it.each([
        [401, 'unauthenticated'],
        [409, 'auth.organization_changed']
    ])('keeps a lost press to be checked where it is answered %i %s', async (status, code) => {
        const never = Promise.reject(new TypeError('Failed to fetch'))
        never.catch(() => {})
        server.runs = [never, problem(status, code, 'Sign in.')]
        await render()
        await press('Run Ship')
        server.link = { status, body: { code, detail: 'Sign in.', organizationId: 'o-2' } }

        await press('Check what became of it')

        expect(container.textContent).toContain('keep this page open, then check again.')
        expect(button('Check what became of it')).toBeDefined()
    })

    const unanswered = () => {
        const never = Promise.reject(new TypeError('Failed to fetch'))
        never.catch(() => {})

        return never
    }
    const readLinks = async () => {
        await act(async () => void queries.invalidateQueries({ queryKey: ['link'] }))
        await settle()
    }

    it.each([
        ['a run was made', () => created, 'Run #7 was created.'],
        ['the answer is still unknown', unanswered, 'Check what became of it']
    ])('keeps the head as it was pressed once %s', async (_case, answer, said) => {
        server.runs = [answer()]
        await render()
        await press('Run Ship')
        const later = view({ outdated: 'action_unavailable', action: null, environment: null })
        server.link = { status: 200, body: later as unknown as Record<string, unknown> }

        await readLinks()

        expect(container.textContent).toContain(said)
        expect(container.querySelector('h1')?.textContent).toBe('Ship v1.2.0')
        expect(container.querySelector('header')?.dataset.place).toBe('orange')
        expect(container.querySelector('header')?.textContent).toContain('Production')
    })

    const outdated = () => ({
        status: 200,
        body: view({ outdated: 'release_changed', action: null }) as unknown as Record<string, unknown>
    })
    const headed = () => [
        container.querySelector('h1')?.textContent,
        container.querySelector('header')?.dataset.place
    ]

    it.each([
        ['answered', true],
        ['closed', false]
    ])('keeps the head while the passkey is asked for, until the prompt is %s', async (_case, confirms) => {
        server.runs = [problem(403, 'auth.step_up_required', 'Confirm with your passkey.'), created]
        let answer = () => {}
        passkey.signIn.mockImplementationOnce(
            () =>
                new Promise<void>((resolve, reject) => {
                    answer = () => (confirms ? resolve() : reject(new Error('The prompt was closed.')))
                })
        )
        await render()
        await press('Run Ship')
        await press('Confirm with your passkey')
        server.link = outdated()
        await readLinks()

        expect(headed()).toEqual(['Ship v1.2.0', 'orange'])

        await act(async () => answer())
        await settle()

        // The form sends nothing for a link that went out of date, so nothing was run.
        expect(posts()).toHaveLength(1)
        expect(headed()).toEqual(['Confirm in Grant', undefined])
    })

    it.each([
        ['a press', [] as Answer[]],
        ['the check of a lost press', [undefined]]
    ])('has a plain head once %s is refused with nothing run', async (_case, lost) => {
        const stale = problem(409, 'run.stale_revision', 'The release changed.')
        server.runs = [...lost.map(() => unanswered()), stale]
        await render()
        server.link = outdated()
        await press('Run Ship')
        if (lost.length) await press('Check what became of it')

        expect(container.textContent).toContain('out of date')
        expect(headed()).toEqual(['Confirm in Grant', undefined])
    })

    it('keeps the head where a check is refused without saying what became of the press', async () => {
        server.runs = [unanswered(), problem(429, 'rate_limited', 'Too many requests.')]
        await render()
        await press('Run Ship')
        server.link = outdated()
        await readLinks()

        await press('Check what became of it')

        expect(container.textContent).toContain('Too many requests.')
        expect(headed()).toEqual(['Ship v1.2.0', 'orange'])
    })

    it.each([
        [401, 'auth.unauthenticated'],
        [409, 'auth.organization_changed']
    ])('shows what a check was answered, though the link was last refused %i %s', async (status, code) => {
        server.runs = [unanswered(), problem(status, code, 'No.'), created]
        const router = await render()
        await press('Run Ship')
        const refusal = problem(status, code, 'No.', { organizationId: 'o-2' })
        server.link = refusal
        await press('Check what became of it')
        // Signed in again, or switched back, and the link not read since.
        server.link = { status: 200, body: view() as unknown as Record<string, unknown> }

        await press('Check what became of it')

        expect(router.state.location.pathname).toBe(`/l/${TOKEN}`)
        expect(container.textContent).toContain('Your press started run #7.')
        // Once the link has been read again, the page goes as before.
        await readLinks()
        server.link = refusal
        await readLinks()
        const gone = status === 401 ? router.state.location.pathname === '/login' : button('Switch to Other')
        expect(gone).toBeTruthy()
    })

    it('keeps what a check was answered until the link has been read again', async () => {
        server.runs = [unanswered(), created]
        const router = await render()
        await press('Run Ship')
        // A good read while the press is unsure is none since its answer.
        await readLinks()
        await press('Check what became of it')
        server.link = problem(401, 'auth.unauthenticated', 'Sign in to continue.')

        await readLinks()

        expect(router.state.location.pathname).toBe(`/l/${TOKEN}`)
        expect(container.textContent).toContain('Your press started run #7.')
    })

    const held = () => problem(409, 'run.lock_conflict', 'Held.')

    it.each([
        [401, 'auth.unauthenticated'],
        [409, 'auth.organization_changed']
    ])('leaves where a press made after the check is refused %i %s', async (status, code) => {
        const refusal = problem(status, code, 'No.', { organizationId: 'o-2' })
        server.runs = [unanswered(), held(), refusal]
        const router = await render()
        await press('Run Ship')
        await press('Check what became of it')
        server.link = refusal

        await press('Run Ship')

        const gone = status === 401 ? router.state.location.pathname === '/login' : button('Switch to Other')
        expect(gone).toBeTruthy()
    })

    it('stays for a press made after the check, whatever was read of the link before it', async () => {
        const refusal = problem(401, 'auth.unauthenticated', 'No.')
        server.runs = [unanswered(), refusal, held(), created]
        const router = await render()
        await press('Run Ship')
        server.link = refusal
        await press('Check what became of it')
        // Signed in again, and the link not read since.
        server.link = { status: 200, body: view() as unknown as Record<string, unknown> }
        await press('Check what became of it')

        await press('Run Ship')

        expect(router.state.location.pathname).toBe(`/l/${TOKEN}`)
        expect(container.textContent).toContain('Run #7 was created.')
    })

    it('carries nothing of a lost press over to another link', async () => {
        server.runs = [unanswered()]
        const router = await render(`/l/${OTHER}`)
        const go = async (token: string) => {
            await act(async () => router.navigate({ to: '/l/$token', params: { token } }))
            await settle()
        }
        await go(TOKEN)
        await press('Run Ship')
        expect(button('Check what became of it')).toBeDefined()

        // The other link, read before, is shown at once.
        await go(OTHER)
        expect(button('Check what became of it')).toBeUndefined()
        expect(button('Run Ship')).toBeDefined()

        server.link = problem(401, 'auth.unauthenticated', 'Sign in to continue.')
        await readLinks()
        expect(router.state.location.pathname).toBe('/login')
    })

    const facts = () => [...container.querySelectorAll('dt')].map((term) => term.textContent)

    it('keeps only who asks under a head that says the rest, and every fact under a plain one', async () => {
        await render()
        expect(facts()).toEqual(['Requested by'])
        expect(container.querySelector('.request__place')?.textContent).toBe('Production (protected)')

        const gone = view({ outdated: 'action_unavailable', action: null })
        server.link = { status: 200, body: gone as unknown as Record<string, unknown> }
        await readLinks()

        expect(container.querySelector('.request--plain')).not.toBeNull()
        expect(facts()).toEqual(['Action', 'Environment', 'Release', 'Project', 'Requested by'])
    })

    it('names who pressed where someone else has signed in since', async () => {
        server.runs = [unanswered(), problem(409, 'auth.session_changed', 'Signed in as someone else.')]
        await render()
        await press('Run Ship')
        const requester = { id: 'u-2', name: 'Bo', email: 'bo@acme.test' }
        server.link = { status: 200, body: view({ requester }) as unknown as Record<string, unknown> }

        await press('Check what became of it')

        expect(container.textContent).toContain('Requested byBo (bo@acme.test)')
        expect(container.textContent).toContain('This press was made as alice@acme.test.')
    })

    it('checks a lost press as it was, though the link has gone out of date since', async () => {
        const never = Promise.reject(new TypeError('Failed to fetch'))
        never.catch(() => {})
        server.runs = [never, created]
        await render()
        await press('Run Ship')
        const outdated = view({ outdated: 'release_changed', pressedRevision: 2 })
        server.link = { status: 200, body: outdated as unknown as Record<string, unknown> }
        await act(async () => void queries.invalidateQueries({ queryKey: ['link'] }))
        await settle()
        expect(container.textContent).toContain('out of date')

        await press('Check what became of it')

        expect(posts()[1]?.body).toEqual(posts()[0]?.body)
        expect(posts()[1]?.headers).toEqual(posts()[0]?.headers)
        expect(container.textContent).toContain('Your press started run #7.')
    })

    it.each<[string, Answer, string]>([
        [
            'another run that has started holds the lock',
            problem(409, 'run.lock_conflict', 'Retry with the same idempotency key and request body.', {
                holder: { id: 'run-0', number: 4, status: 'running', version: 3 }
            }),
            'Run #4 holds the lock this action needs and is running, so nothing was run. Wait until it ends, then press Run Ship again.'
        ],
        [
            'a run that was not sent yet holds the lock',
            problem(409, 'run.lock_conflict', 'Retry with the same idempotency key and request body.', {
                holder: { id: 'run-0', number: 4, status: 'awaiting_approval', version: 1 }
            }),
            'Run #4 holds the lock this action needs and is awaiting approval, so nothing was run. Wait until it ends, then press Run Ship again. While it has not been sent to your provider, its requester, a project admin or an organization owner or admin can also cancel it. That is done on the run’s own page.'
        ],
        [
            'a run it cannot name holds the lock',
            problem(409, 'run.lock_conflict', 'Retry with the same idempotency key and request body.'),
            'Another run holds the lock this action needs, so nothing was run. Wait until it ends, then press Run Ship again.'
        ],
        [
            'the action succeeded for this build',
            problem(409, 'run.rerun_not_allowed', 'Check that run.', {
                blockedBy: { id: 'r', number: 6, status: 'succeeded' }
            }),
            'Run #6 of Ship has already succeeded for this build of v1.2.0 on Production, so nothing was run. Running it again takes a new build of v1.2.0, or another release.'
        ],
        [
            'a run of this build waits for approval',
            problem(409, 'run.rerun_not_allowed', 'Check that run.', {
                blockedBy: { id: 'r', number: 7, status: 'awaiting_approval' }
            }),
            'Run #7 of Ship for this build of v1.2.0 on Production is waiting for approval, so nothing was run. Wait for it, and press Run Ship again if it does not succeed.'
        ],
        [
            'a run of this build is under way',
            problem(409, 'run.rerun_not_allowed', 'Check that run.', {
                blockedBy: { id: 'r', number: 8, status: 'queued' }
            }),
            'Run #8 of Ship for this build of v1.2.0 on Production is still under way, so nothing was run. Wait for it, and press Run Ship again if it does not succeed.'
        ],
        [
            'a rerun refusal names no run',
            problem(409, 'run.rerun_not_allowed', 'Check that run or choose an eligible release revision.'),
            'Check that run or choose an eligible release revision.'
        ],
        [
            'the link already asked for a run',
            problem(422, 'idempotency.mismatch', 'Retry the original request unchanged.'),
            'This link already asked for a run'
        ],
        [
            'the role does not allow it',
            problem(403, 'run.not_in_run_list', 'Team-only guards are not supported yet.'),
            'You are not allowed to run Ship, so nothing was run. Ask a project admin to allow your role or verified email in the action’s run guard.'
        ],
        [
            'the run list names only teams',
            problem(403, 'run.not_in_run_list', 'Team-only guards are not supported yet.', {
                teamsOnly: true
            }),
            'Nobody can run Ship yet, so nothing was run: its run guard names only teams. Team-only guards are not supported yet. Ask a project admin to name roles or verified emails in it.'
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

    it('points to the page of a run that holds the lock and can still be cancelled', async () => {
        const holder = { id: 'run-0', number: 4, status: 'queued', version: 1 }
        server.runs = [problem(409, 'run.lock_conflict', 'Retry.', { holder })]
        await render()
        await press('Run Ship')

        const link = [...container.querySelectorAll('a')].find((a) => a.textContent === 'Open run #4')
        expect(link?.getAttribute('href')).toBe('/projects/web/runs/4')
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

    it('sends a person with no passkey to add one', async () => {
        server.runs = [problem(403, 'auth.passkey_required', 'Running this action needs a passkey.')]
        await render()

        await press('Run Ship')

        // The page's own words, not the API's.
        expect(container.textContent).toContain('you have no passkey yet. Nothing was run.')
        expect(container.textContent).toContain('press Run Ship again')
        expect(container.querySelector('a[href="/account/passkeys"]')?.textContent).toBe('Add a passkey')
        expect(button('Confirm with your passkey')).toBeUndefined()
    })

    it('says in its own words that the server cannot take a passkey', async () => {
        server.runs = [problem(403, 'auth.passkey_unavailable', 'GRANT_BASE_URL is an IP address.')]
        await render()

        await press('Run Ship')

        expect(container.textContent).toContain('this server cannot take passkeys. Nothing was run.')
        expect(container.textContent).toContain('Ask whoever runs Grant')
        expect(button('Confirm with your passkey')).toBeUndefined()
    })

    it('confirms with a passkey in place and sends the same request again', async () => {
        server.runs = [problem(403, 'auth.step_up_required', 'Send it with the same key.'), created]
        const router = await render()
        await press('Run Ship')
        // The page's own words, and no other way to sign in: a provider would confirm nothing.
        expect(container.textContent).toContain('needs a passkey confirmation')
        expect(container.textContent).not.toContain('the same key')
        expect(container.querySelector('a[href="/login"]')).toBeNull()

        await press('Confirm with your passkey')

        expect(passkey.signIn).toHaveBeenCalledOnce()
        const [refused, taken] = posts()
        expect(posts()).toHaveLength(2)
        expect(taken?.headers['idempotency-key']).toBe(refused?.headers['idempotency-key'])
        expect(taken?.body).toEqual(refused?.body)
        expect(container.textContent).toContain('Run #7 was created')
        expect(router.state.location.pathname).toBe(`/l/${TOKEN}`)
    })

    /** A passkey prompt that stays open until what this returns is called. */
    function openPrompt() {
        let answer = () => {}
        passkey.signIn.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    answer = resolve
                })
        )

        return async () => {
            await act(async () => answer())
            await settle()
        }
    }

    const needsConfirmation = problem(403, 'auth.step_up_required', 'Confirm.')
    const REASON = 'textarea[name="reason"]'

    it('holds the form while a passkey is asked for, then sends exactly what was refused', async () => {
        server.runs = [needsConfirmation, created]
        await render()
        await type(REASON, 'Ship the fix')
        await press('Run Ship')
        const answer = openPrompt()

        await press('Confirm with your passkey')

        expect(container.querySelector('fieldset')?.disabled).toBe(true)
        await answer()
        const [refused, taken] = posts()
        expect(posts()).toHaveLength(2)
        expect(refused?.body).toMatchObject({ reason: 'Ship the fix' })
        expect(taken?.body).toEqual(refused?.body)
    })

    it('offers no confirmation once the form holds something else than was refused', async () => {
        server.runs = [needsConfirmation, created]
        await render()
        await press('Run Ship')

        await type(REASON, 'Changed my mind')
        expect(button('Confirm with your passkey')).toBeUndefined()

        await type(REASON, '')
        expect(button('Confirm with your passkey')).toBeDefined()
        expect(posts()).toHaveLength(1)
    })

    it.each([
        [
            'the link changed',
            async () => {
                server.link = {
                    status: 200,
                    body: view({ pressedRevision: 4 }) as unknown as Record<string, unknown>
                }
                await act(async () => queries.refetchQueries({ queryKey: ['link', TOKEN] }))
                await settle()
            }
        ],
        [
            'the page was left',
            async () => {
                const away = [...container.querySelectorAll('a')].find(
                    (each) => each.textContent === 'Open the release'
                )
                await act(async () => away?.click())
                await settle()
            }
        ]
    ])('sends nothing when %s while the passkey was asked for', async (_what, meanwhile) => {
        server.runs = [needsConfirmation, created]
        await render()
        await press('Run Ship')
        const answer = openPrompt()
        await press('Confirm with your passkey')

        await meanwhile()
        await answer()

        expect(passkey.signIn).toHaveBeenCalledOnce()
        expect(posts()).toHaveLength(1)
    })

    const behind = {
        ...problem(503, 'auth.clock_skew', 'The server and database clocks differ.'),
        headers: { 'retry-after': '0' }
    }

    it.each([
        ['once the database has caught up', [needsConfirmation, behind, created], 'Run #7 was created'],
        ['and no third time', [needsConfirmation, behind, behind, created], 'clocks differ']
    ])('sends a confirmed request again %s', async (_what, answers, said) => {
        server.runs = [...answers]
        await render()
        await press('Run Ship')

        await press('Confirm with your passkey')

        expect(posts()).toHaveLength(3)
        expect(new Set(posts().map((post) => JSON.stringify([post.body, post.headers]))).size).toBe(1)
        expect(container.textContent).toContain(said)
    })

    it('holds the form until a request sent again after a confirmation has been answered', async () => {
        let answer = (_answer: Answer) => {}
        const slow = new Promise<Answer>((resolve) => {
            answer = resolve
        })
        server.runs = [needsConfirmation, behind, slow]
        await render()
        await press('Run Ship')

        await press('Confirm with your passkey')

        expect(posts()).toHaveLength(3)
        expect(container.querySelector('fieldset')?.disabled).toBe(true)
        await act(async () => answer(created))
        await settle()
        expect(container.textContent).toContain('Run #7 was created')
    })

    it('leaves a press that followed no confirmation to the person', async () => {
        server.runs = [behind, created]
        await render()

        await press('Run Ship')

        expect(posts()).toHaveLength(1)
        expect(container.textContent).toContain('clocks differ')
    })

    it('says why a passkey confirmation failed, and sends nothing again', async () => {
        server.runs = [problem(403, 'auth.step_up_required', 'Confirm.'), created]
        passkey.signIn.mockRejectedValueOnce(new Error('The passkey prompt was closed.'))
        await render()
        await press('Run Ship')

        await press('Confirm with your passkey')

        expect(container.textContent).toContain('The passkey prompt was closed.')
        expect(posts()).toHaveLength(1)
        expect(button('Confirm with your passkey')?.disabled).toBe(false)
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

        const switched = server.requests.find((request) => request.url === '/api/v1/me/active-org')
        expect(switched?.body).toEqual({ organizationId: 'o-1' })
        // For the person the page was read for, so that it is refused once someone else is signed in.
        expect(switched?.headers['x-grant-viewer']).toBe('u-1')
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

    it('offers no switch before it is known who would be switching', async () => {
        server.meFails = true
        server.link = problem(409, 'auth.organization_changed', 'This link belongs to another one.', {
            organizationId: 'o-2'
        })

        await render()

        expect(button('Switch to that organization')?.disabled).toBe(true)
        expect(container.textContent).toContain('No.')
    })

    it('says what is wrong with a link that does not open', async () => {
        server.link = problem(410, 'link.expired', 'This link has ended. Press the button on the card again.')
        await render()

        expect(container.textContent).toContain('This link has ended.')
        expect(button('Run Ship')).toBeUndefined()
    })

    it('presses in Thai and says a refusal in Thai', async () => {
        await chooseLocale('th')
        server.runs = [problem(403, 'auth.passkey_required', 'No passkey.')]

        await render()
        await press('รัน Ship')

        expect(container.textContent).toContain('Action นี้ต้องยืนยันด้วย Passkey และคุณยังไม่มี Passkey')
    })

    it('says in Thai why a start was refused, by the server’s words', async () => {
        await chooseLocale('th')
        server.runs = [
            problem(423, 'run.freeze_active', 'No run was created because of a freeze.', {
                title: 'The environment is frozen',
                words: { id: 'run.freeze_active.start_frozen' }
            })
        ]

        await render()
        await press('รัน Ship')

        expect(container.textContent).toContain('ยังไม่ได้สร้าง Run เพราะอยู่ในช่วง Freeze')
        expect(container.textContent).not.toContain('No run was created')
    })

    it('says in Thai why a link does not open', async () => {
        await chooseLocale('th')
        server.link = problem(
            410,
            'link.expired',
            'This link has ended. Press the button on the card again.',
            {
                words: { id: 'link.expired' }
            }
        )

        await render()

        expect(container.textContent).toContain('ลิงก์นี้หมดอายุแล้ว')
        expect(container.textContent).not.toContain('This link has ended.')
    })

    it('says in Thai why a press was refused where the organization changed, and offers the switch', async () => {
        await chooseLocale('th')
        server.runs = [problem(409, 'auth.organization_changed', 'This session no longer works there.')]
        await render()
        server.link = problem(409, 'auth.organization_changed', 'This link belongs to another one.', {
            organizationId: 'o-2',
            words: { id: 'auth.organization_changed.link' }
        })
        await press('รัน Ship')

        expect(container.textContent).toContain('ลิงก์นี้เป็นขององค์กรอื่นของคุณที่ไม่ได้เลือกอยู่')
        expect(container.textContent).not.toContain('This session no longer works there.')
        expect(button('สลับไปที่ Other')).toBeDefined()
    })

    it('says the link and its refusal in Thai', async () => {
        await chooseLocale('th')
        const stale = view({ outdated: 'release_changed', action: null })
        server.link = { status: 200, body: stale as unknown as Record<string, unknown> }

        await render()

        expect(container.querySelector('h1')?.textContent).toBe('ยืนยันใน Grant')
        expect(container.textContent).toContain('การ์ดนี้ล้าสมัย: Release เปลี่ยนนับตั้งแต่โพสต์')
        expect(container.textContent).toContain('ผู้ขอ')
    })
})

describe('the fields an action asks for', () => {
    const field = (key: string, type: string, patch: object = {}) => ({
        key,
        label: key,
        type,
        help: '',
        required: false,
        conditional: false,
        supported: true,
        default: null,
        options: [] as Array<{ value: string; label: string }>,
        ...patch
    })
    const options = [
        { value: 'eu', label: 'Europe' },
        { value: 'us', label: 'America' }
    ]
    const asking = (inputs: ReturnType<typeof field>[]) => {
        server.link = {
            status: 200,
            body: view({
                action: { id: 'ship', label: 'Ship', style: 'primary', inputs }
            }) as unknown as Record<string, unknown>
        }
    }

    async function choose(selector: string, value: string) {
        const select = container.querySelector(selector) as HTMLSelectElement

        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, value)
            select.dispatchEvent(new Event('change', { bubbles: true }))
        })
    }

    const sent = () => (posts()[0]?.body as { inputs?: unknown } | undefined)?.inputs
    const tick = async (selector: string) =>
        act(async () => (container.querySelector(selector) as HTMLInputElement).click())

    it('sends each value as the type its field takes, and nothing for an empty one', async () => {
        asking([
            field('notes', 'textarea'),
            field('title', 'text'),
            field('copies', 'number'),
            field('notify', 'boolean'),
            field('region', 'select', { options }),
            field('also', 'multiselect', { options }),
            field('at', 'datetime'),
            field('empty', 'text')
        ])
        await render()
        await type('textarea[name="notes"]', 'Two fixes')
        await type('input[name="title"]', 'Hotfix')
        await type('input[name="copies"]', '3')
        await choose('select[name="notify"]', 'false')
        await choose('select[name="region"]', 'us')
        await tick('input[name="also"][value="eu"]')
        await type('input[name="at"]', '2026-12-31T09:30')
        await press('Run Ship')

        expect(sent()).toEqual({
            notes: 'Two fixes',
            title: 'Hotfix',
            copies: 3,
            notify: false,
            region: 'us',
            also: ['eu'],
            at: new Date('2026-12-31T09:30').toISOString()
        })
    })

    it('starts with the configured defaults, which can be cleared', async () => {
        asking([
            field('title', 'text', { default: 'Release' }),
            field('copies', 'number', { default: 2 }),
            field('notify', 'boolean', { default: true }),
            field('also', 'multiselect', { options, default: ['us'] })
        ])
        await render()
        await type('input[name="title"]', '')
        await press('Run Ship')

        expect(sent()).toEqual({
            copies: 2,
            notify: true,
            also: ['us']
        })
    })

    it('says beside each field what is wrong with it', async () => {
        asking([field('title', 'text', { required: true, help: 'Shown on the card.' })])
        server.runs = [
            problem(422, 'validation.failed', 'Correct the listed inputs and retry.', {
                errors: [
                    {
                        pointer: '/inputs/title',
                        code: 'invalid_input',
                        message: 'Enter a value for this required input.'
                    }
                ]
            })
        ]
        await render()

        expect(container.textContent).toContain('title (required)')
        expect(container.textContent).toContain('Shown on the card.')
        await press('Run Ship')

        const input = container.querySelector('input[name="title"]') as HTMLInputElement
        const note = container.querySelector(`[id="${input.getAttribute('aria-describedby')}"]`)

        expect(input.getAttribute('aria-invalid')).toBe('true')
        expect(note?.textContent).toContain('Enter a value for this required input.')
    })

    it('lists what is wrong with no field it shows', async () => {
        asking([field('title', 'text')])
        server.runs = [
            problem(422, 'validation.failed', 'Correct the listed inputs and retry.', {
                errors: [{ pointer: '/inputs/gone', message: 'Remove this input.' }]
            })
        ]
        await render()
        await press('Run Ship')

        expect(container.textContent).toContain('/inputs/gone Remove this input.')
    })

    // A key may be the name of something every plain object has.
    it.each(['at', 'constructor'])(
        'sends a configured moment of the input %s as configured while it is left alone',
        async (key) => {
            const configured = '2026-12-31T09:30:15.250+07:00'
            const local = new Date(configured)
            const two = (n: number) => String(n).padStart(2, '0')

            asking([field(key, 'datetime', { default: configured })])
            server.runs = [problem(422, 'validation.failed', 'Enter a reason.'), created]
            await render()

            expect((container.querySelector(`input[name="${key}"]`) as HTMLInputElement).value).toBe(
                `${local.getFullYear()}-${two(local.getMonth() + 1)}-${two(local.getDate())}T${two(local.getHours())}:${two(local.getMinutes())}:15`
            )
            await press('Run Ship')
            expect(sent()).toEqual({ [key]: configured })

            await type(`input[name="${key}"]`, '2027-01-02T08:00')
            await press('Run Ship')
            expect((posts()[1]?.body as { inputs?: unknown } | undefined)?.inputs).toEqual({
                [key]: new Date('2027-01-02T08:00').toISOString()
            })
        }
    )

    // The server refuses these even empty, so pressing Run could never start anything.
    it.each([
        ['of a type it cannot take', field('who', 'user', { supported: false })],
        ['with choices loaded from elsewhere', field('who', 'select', { supported: false })],
        ['required, with no choice to make', field('who', 'multiselect', { required: true })]
    ])('offers no Run for an action with a field %s', async (_, one) => {
        asking([one])
        await render()

        expect(container.textContent).toContain('This action cannot be run yet')
        expect(container.textContent).toContain('cannot be filled in here yet')
        expect(button('Run Ship')?.disabled).toBe(true)
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()
        expect(posts()).toEqual([])
    })

    // The server takes a moment only with seconds and a zone, on a day that exists.
    it.each(['2026-12-31T09:30', '2026-12-31', '2026-12-31T09:30Z', '2026-02-30T10:00:00Z'])(
        'sends the configured %s as the control shows it',
        async (configured) => {
            asking([field('at', 'datetime', { default: configured })])
            await render()

            const shown = (container.querySelector('input[name="at"]') as HTMLInputElement).value

            expect(shown).not.toBe('')
            await press('Run Ship')
            expect(sent()).toEqual({ at: new Date(shown).toISOString() })
        }
    )

    it.each<[string, unknown]>([
        ['yes', 'yes'],
        ['1', 1],
        ['a written true', 'true']
    ])('takes a yes-or-no default of %s for none', async (_, configured) => {
        asking([field('notify', 'boolean', { default: configured })])
        await render()

        expect((container.querySelector('select[name="notify"]') as HTMLSelectElement).value).toBe('')
        await press('Run Ship')
        expect(posts()[0]?.body).not.toHaveProperty('inputs')
    })

    // A browser takes a year of five digits; the clock of a page does not.
    it('says beside the field that a moment cannot be read, and sends nothing until it can', async () => {
        asking([field('at', 'datetime')])
        await render()

        const input = container.querySelector('input[name="at"]') as HTMLInputElement

        // happy-dom drops such a value, so the control is made to hold what Chrome would.
        Object.defineProperty(input, 'value', {
            configurable: true,
            get: () => '20261-12-31T09:30',
            set: () => {}
        })
        await act(async () => {
            input.dispatchEvent(new Event('input', { bubbles: true }))
        })

        const note = container.querySelector(`[id="${input.getAttribute('aria-describedby')}"]`)

        expect(input.getAttribute('aria-invalid')).toBe('true')
        expect(note?.textContent).toContain('not a date and time')
        expect(button('Run Ship')?.disabled).toBe(true)
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()
        expect(posts()).toEqual([])
        expect(container.textContent).not.toContain('Invalid time value')

        Reflect.deleteProperty(input, 'value')
        await type('input[name="at"]', '2026-12-31T09:30')
        await press('Run Ship')
        expect(sent()).toEqual({ at: new Date('2026-12-31T09:30').toISOString() })
    })

    it('drops a choice that the action no longer offers', async () => {
        const fields = (offered: typeof options) => [
            field('region', 'select', { options: offered }),
            field('also', 'multiselect', { options: offered }),
            field('usual', 'multiselect', { options: offered, default: ['us'] })
        ]

        asking(fields(options))
        server.runs = [problem(409, 'run.stale_revision', 'Reload the release.'), created]
        await render()
        await choose('select[name="region"]', 'us')
        await tick('input[name="also"][value="us"]')
        await tick('input[name="also"][value="eu"]')
        asking(fields(options.slice(0, 1)))
        await press('Run Ship')

        expect(sent()).toEqual({ region: 'us', also: ['us', 'eu'], usual: ['us'] })
        expect((container.querySelector('select[name="region"]') as HTMLSelectElement).value).toBe('')
        await press('Run Ship')

        expect((posts()[1]?.body as { inputs?: unknown } | undefined)?.inputs).toEqual({ also: ['eu'] })
    })

    it('says which fields it cannot take, and which apply only sometimes', async () => {
        // Hidden, such a field is not asked for: the server decides.
        asking([
            field('who', 'user', { supported: false, conditional: true }),
            field('extra', 'text', { conditional: true })
        ])
        await render()

        expect(container.textContent).toContain('who cannot be filled in here yet')
        expect(container.textContent).toContain('Leave empty if it does not apply.')
        await press('Run Ship')

        expect(posts()[0]?.body).not.toHaveProperty('inputs')
    })
})

describe('the controls of the page', () => {
    it('has one for every type a run can ask for', () => {
        expect([...DRAWN].toSorted()).toEqual([...RUNNABLE_INPUT_TYPES].toSorted())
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

    it('has a provider come back to a run, whose address Grant gives to CI', async () => {
        await render(`/login?next=${encodeURIComponent('/projects/web/runs/7')}`)
        await press('Continue with Acme SSO')

        expect(server.requests.find((request) => request.url === '/api/auth/sign-in/social')?.body).toEqual(
            expect.objectContaining({ callbackURL: '/projects/web/runs/7' })
        )
    })

    it.each(['approve', 'reject', 'cancel'])(
        'comes back to a run with what its link is for: %s',
        async (intent) => {
            const next = `/projects/web/runs/7?intent=${intent}`
            await render(`/login?next=${encodeURIComponent(next)}`)
            await press('Continue with Acme SSO')

            expect(
                server.requests.find((request) => request.url === '/api/auth/sign-in/social')?.body
            ).toEqual(expect.objectContaining({ callbackURL: next }))
        }
    )

    // Only the pages Grant itself sends people to are returned to: the address bar is anyone's to write.
    it.each([
        'https://evil.example/l/a.b',
        '//evil.example',
        '/projects',
        '/l/a.b/../../x',
        '/l/',
        '/projects/web/runs/0',
        '/projects/web/runs/7?intent=delete',
        '/projects/web/runs/7?intent=approve&next=//evil.example',
        '/projects/web/runs/7?token=abc',
        '/projects/web/runs/7#intent=approve',
        '/account/passkeys?intent=approve',
        '/projects/web/runs/7?org=',
        '/projects/web/runs/7?org=o-1&token=abc',
        '/projects/web/releases/rel-1?org=o-1&intent=approve',
        '/projects/web/releases/rel-1?org=//evil.example',
        '/tokens?org=o-1',
        '/projects/web/runs/7/../../../tokens',
        '/projects/a/b/runs/7'
    ])('does not follow %s after signing in', async (next) => {
        const router = await render(`/login?next=${encodeURIComponent(next)}`)

        await press('Sign in with a passkey')

        expect(router.state.location.pathname).toBe('/')
    })
})
