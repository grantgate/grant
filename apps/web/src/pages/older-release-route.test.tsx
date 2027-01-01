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
import { Organizations } from '../home.tsx'
import { chooseLocale } from '../i18n.ts'
import { createQueryClient } from '../query-client.ts'
import { OlderReleaseRoute } from './older-release-route.tsx'

const SECRET = 'correct-horse-battery-staple-correct-horse'

/** The ETags Grant gives these settings: a hash in quotes. */
const tag = (digit: string) => `"${digit.repeat(64)}"`

const published = {
    revisionId: 'r-1',
    number: 1,
    publishedBy: null,
    publishedAt: null,
    document: {
        releaseTypes: [
            {
                id: 'web',
                name: 'Web app',
                detection: { sources: [{ kind: 'api' }] },
                fields: [
                    { key: 'image', label: 'Image', type: 'image_ref' },
                    { key: 'notes', label: 'Notes', type: 'text' },
                    { key: 'build', label: 'Build', type: 'number' }
                ]
            },
            // A name every object answers to.
            { id: 'constructor', name: 'Odd', detection: { sources: [{ kind: 'api' }] }, fields: [] },
            // Takes nothing from the API: a pipeline cannot announce it.
            { id: 'hand', name: 'By hand', detection: { sources: [{ kind: 'manual' }] } },
            // An announcement names no repository, so this source takes none.
            { id: 'narrow', name: 'Narrowed', detection: { sources: [{ kind: 'api', source: 'repo' }] } }
        ]
    }
}

type Answer = { status: number; body: unknown; etag?: string | null }

const passkey = vi.hoisted(() => ({ signIn: vi.fn(async () => {}) }))

vi.mock('../passkey.ts', () => ({ signInWithPasskey: passkey.signIn }))

const server = {
    user: { id: 'u-1', email: 'owner@acme.test' },
    passkey: false,
    permissions: ['org.manage'] as string[],
    /** Whether project draft is archived. */
    draftArchived: false,
    settings: { status: 200, body: {} } as Answer,
    config: { status: 200, body: published } as Answer,
    put: null as Answer | null,
    /** What gets lost of a save: the request, the answer to one that was taken, or a proxy says so instead. */
    drop: null as 'request' | 'answer' | 'gateway' | null,
    /** What every read of the settings answers instead, a save's own effect notwithstanding. */
    unreadable: null as Answer | null,
    secret: null as Answer | null,
    /** Holds back the answer to a save until it resolves. */
    held: null as Promise<void> | null,
    requests: [] as Array<{ method: string; url: string; headers: Record<string, string>; body: unknown }>
}

const mapping = { 'acme/web': { project: 'web', artifactField: { web: 'image' } } }

const saved = (patch: Partial<LegacyReleaseSettings> = {}, etag: string | null = tag('a')): Answer => ({
    status: 200,
    etag,
    body: {
        repositories: mapping,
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
        const auth = server.passkey ? { providers: [], passkey: true } : undefined

        return { status: 200, body: { version: 't', edition: 'node', setupRequired: false, auth } }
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

    if (url === '/api/v1/legacy-release') {
        if (method === 'GET') return server.unreadable ?? server.settings

        const { repositories } = JSON.parse(init.body as string) as Pick<
            LegacyReleaseSettings,
            'repositories'
        >
        if (server.drop === 'request') return { status: 0, body: {} }

        const answer = server.put ?? { status: 200, body: { repositories }, etag: tag('b') }

        // What the server takes, it answers from then on.
        if (answer.status === 200) {
            server.settings = saved(answer.body as Pick<LegacyReleaseSettings, 'repositories'>, answer.etag)
        }

        return server.drop === 'gateway' ? problem(502, 'x', 'Bad gateway.') : answer
    }

    if (url.startsWith('/api/v1/projects?')) {
        return {
            status: 200,
            body: {
                items: [
                    { id: 'p-1', slug: 'web', name: 'Web' },
                    { id: 'p-2', slug: 'draft', name: 'Draft', archived: server.draftArchived }
                ],
                nextCursor: null
            }
        }
    }

    if (url === '/api/v1/projects/web/config') {
        return server.config
    }

    if (url === '/api/v1/projects/draft/config') {
        return problem(404, 'project.not_published', 'Not published.')
    }

    throw new Error(`unexpected ${method} ${url}`)
}

let container: HTMLDivElement
let root: Root
let queries: QueryClient
let router: ReturnType<typeof createRouter>

beforeEach(() => {
    Object.assign(server, {
        user: { id: 'u-1', email: 'owner@acme.test' },
        permissions: ['org.manage'],
        draftArchived: false,
        settings: saved(),
        config: { status: 200, body: published },
        put: null,
        drop: null,
        unreadable: null,
        secret: null,
        held: null,
        passkey: false,
        requests: []
    })
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
            const answer = respond(url, init)

            if (init?.method === 'PUT') await server.held
            if (init?.method === 'PUT' && (server.drop === 'request' || server.drop === 'answer')) {
                throw new TypeError('Failed to fetch')
            }

            return new Response(JSON.stringify(answer.body), {
                status: answer.status,
                headers: answer.etag ? { etag: answer.etag } : {}
            })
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
    router = createRouter({
        routeTree: rootRoute.addChildren([
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/organizations',
                component: Organizations
            }),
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

    it('keeps what was typed when saving needs a confirmation', async () => {
        server.secret = problem(403, 'auth.step_up_required', 'Confirm with your passkey, then save again.')
        await render()

        await type(SECRET)
        await press()

        expect(alerts()[0]).toContain('Confirm with your passkey, then save again.')
        // A provider sign-in would confirm nothing.
        expect(container.querySelector('a[href="/login"]')).toBeNull()
        expect(secretField().value).toBe(SECRET)
    })

    it('saves what was typed again after a confirmation with a passkey', async () => {
        server.passkey = true
        server.secret = problem(403, 'auth.step_up_required', 'Confirm.')
        await render()
        await type(SECRET)
        await press()
        server.secret = null
        const confirm = [...container.querySelectorAll('button')].find(
            (each) => each.textContent === 'Confirm with your passkey'
        )

        confirm?.focus()
        await act(async () => confirm?.click())
        await settle()

        expect(passkey.signIn).toHaveBeenCalledOnce()
        // The button that confirmed is gone with the refusal it stood under.
        expect(document.activeElement).toBe(saveButton())
        expect(puts().map((put) => put.body)).toEqual([{ value: SECRET }, { value: SECRET }])
        expect(text()).toContain('Saved.')
        expect(secretField().value).toBe('')
    })

    it('holds the form while a passkey is asked for, so that what is typed is not lost', async () => {
        server.passkey = true
        server.secret = problem(403, 'auth.step_up_required', 'Confirm.')
        await render()
        await type(SECRET)
        await press()
        server.secret = null
        let answer = () => {}
        passkey.signIn.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    answer = resolve
                })
        )
        const confirm = [...container.querySelectorAll('button')].find(
            (each) => each.textContent === 'Confirm with your passkey'
        )

        await act(async () => confirm?.click())
        await settle()

        expect(shut(secretField())).toBe(true)
        await act(async () => answer())
        await settle()
        expect(puts().map((put) => put.body)).toEqual([{ value: SECRET }, { value: SECRET }])
        expect(shut(secretField())).toBe(false)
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

/** The repository rows, each a group of its own. */
const rows = () => [...container.querySelectorAll('fieldset fieldset')]
const control = <T extends HTMLInputElement | HTMLSelectElement = HTMLSelectElement>(
    row: number,
    label: string
) =>
    [...(rows()[row - 1]?.querySelectorAll('label') ?? [])]
        .find((each) => each.querySelector('span')?.textContent === label)
        ?.querySelector('input, select') as T
const named = (row: number) => control<HTMLInputElement>(row, 'Name')

async function fill(element: HTMLInputElement | HTMLSelectElement, value: string) {
    await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')?.set
        setter?.call(element, value)
        element.dispatchEvent(new Event('input', { bubbles: true }))
        element.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle()
}

async function click(label: string) {
    const found = [...container.querySelectorAll('button')].find((each) => each.textContent === label)

    await act(async () => found?.click())
    await settle()
}

/** As when the page reads again: on focus, or after a save. */
async function readAgain(queryKey: string[] = ['older-release-route']) {
    await act(async () => {
        await queries.invalidateQueries({ queryKey })
    })
    await settle()
}

const save = () => click('Save repositories')
const sent = () => puts().map(({ body }) => (body as { repositories: unknown }).repositories)
const newer = 'Someone else saved the repositories since you began changing these.'

describe('the repositories of the older release route', () => {
    it('says in the picker which projects are archived', async () => {
        server.draftArchived = true
        await render()

        expect([...control(1, 'Project').options].map((option) => option.textContent)).toEqual([
            'Choose a project',
            'Web',
            'Draft (archived)'
        ])
    })

    it('shows what is saved, with the fields that can take an artifact', async () => {
        await render()

        expect(named(1).value).toBe('acme/web')
        expect(rows()[0]?.querySelector('legend')?.textContent).toBe('Repository 1')
        expect(control(1, 'Project').value).toBe('web')
        expect(control(1, 'Artifact of Web app').value).toBe('image')
        expect([...control(1, 'Artifact of Web app').options].map((option) => option.value)).toEqual([
            '',
            'image',
            'notes'
        ])
        // Nothing saved for it: no stray option from a name every object has.
        expect(control(1, 'Artifact of Odd').options).toHaveLength(1)
        expect(control(1, 'Artifact of By hand')).toBeUndefined()
        expect(control(1, 'Artifact of Narrowed')).toBeUndefined()
        // Under the key the other pages read a configuration with.
        expect(queries.getQueryData(['config', 'o-1', 'web'])).toBeDefined()
    })

    it('saves them over the version read, names trimmed, and the next over the new one', async () => {
        await render()

        await click('Add a repository')
        expect(document.activeElement).toBe(named(2))
        await fill(named(2), ' acme/api ')
        await fill(control(2, 'Project'), 'web')
        await fill(control(2, 'Artifact of Web app'), 'notes')
        server.settings = saved(
            { repositories: { ...mapping, 'acme/api': { project: 'web', artifactField: { web: 'notes' } } } },
            tag('b')
        )
        await save()

        expect(puts()[0]?.headers).toMatchObject({ 'if-match': tag('a'), 'x-grant-viewer': 'u-1' })
        expect(sent()[0]).toEqual({
            'acme/web': { project: 'web', artifactField: { web: 'image' } },
            'acme/api': { project: 'web', artifactField: { web: 'notes' } }
        })
        expect(text()).toContain('Saved.')
        expect(named(2).value).toBe('acme/api')

        await save()
        expect(puts()[1]?.headers['if-match']).toBe(tag('b'))
    })

    it('keeps what was saved when the read after it fails', async () => {
        await render()
        await fill(named(1), 'acme/new')
        server.unreadable = problem(400, 'x', 'The settings could not be read.')

        await save()
        await save()

        expect(named(1).value).toBe('acme/new')
        expect(puts()[1]?.headers['if-match']).toBe(tag('b'))
        expect(alerts()).toContain('The settings could not be read.')
    })

    it('takes a row away and moves to what is left', async () => {
        await render()
        await click('Add a repository')

        await click('Remove repository 2')
        expect(document.activeElement).toBe(named(1))
        await click('Remove repository 1')
        expect(document.activeElement?.textContent).toBe('Add a repository')
        await save()

        expect(sent()).toEqual([{}])
    })

    it('keeps the fields chosen for each project of a row', async () => {
        await render()

        await fill(control(1, 'Project'), 'draft')
        expect(text()).toContain('Draft has no published configuration yet')
        await fill(control(1, 'Project'), 'web')
        expect(control(1, 'Artifact of Web app').value).toBe('image')
        await fill(control(1, 'Project'), 'draft')
        await save()

        expect(sent()).toEqual([{ 'acme/web': { project: 'draft', artifactField: {} } }])
    })

    it('shows a saved field that the project no longer has, so that it can be changed', async () => {
        server.settings = saved({
            repositories: { 'acme/web': { project: 'web', artifactField: { web: 'digest', gone: 'x' } } }
        })
        await render()

        expect(control(1, 'Artifact of Web app').value).toBe('digest')
        expect(control(1, 'Artifact of gone').selectedOptions[0]?.textContent).toBe('x (not in the project)')
        await fill(control(1, 'Artifact of gone'), '')
        await save()

        expect(sent()).toEqual([{ 'acme/web': { project: 'web', artifactField: { web: 'digest' } } }])
    })

    it('says of a field that is there that it cannot hold an artifact', async () => {
        server.settings = saved({
            repositories: { 'acme/web': { project: 'web', artifactField: { web: 'build' } } }
        })
        await render()

        expect(control(1, 'Artifact of Web app').selectedOptions[0]?.textContent).toBe(
            'build (not text, a URL or an image reference)'
        )
    })

    it('says of a type that is there that it takes nothing from the API', async () => {
        server.settings = saved({
            repositories: { 'acme/web': { project: 'web', artifactField: { narrow: 'image' } } }
        })
        await render()

        const chosen = control(1, 'Artifact of Narrowed')
        expect(chosen.selectedOptions[0]?.textContent).toBe('image (this type takes nothing from the API)')
    })

    it('does not send a repository listed twice, spaces aside', async () => {
        await render()

        await click('Add a repository')
        await fill(named(2), 'acme/web ')
        await fill(control(2, 'Project'), 'web')
        await save()

        expect(puts()).toEqual([])
        expect(alerts()).toContain('acme/web is listed twice. Remove one of them.')
    })

    it('says a repository listed twice in Thai', async () => {
        await chooseLocale('th')
        try {
            await render()
            await click('เพิ่ม Repository')
            await fill(control(2, 'ชื่อ'), 'acme/web ')
            await fill(control(2, 'โปรเจกต์'), 'web')
            await click('บันทึก Repositories')

            expect(puts()).toEqual([])
            expect(alerts()).toContain('มี acme/web ซ้ำสองรายการ ลบอันหนึ่งออก')
        } finally {
            await chooseLocale('en', false)
        }
    })

    it('says in the alert what was refused, by the longest name, and goes to the field', async () => {
        server.settings = saved({
            repositories: { acme: { project: 'web', artifactField: {} }, ...mapping }
        })
        server.put = problem(422, 'validation.failed', 'Fix what errors lists and save again.', {
            errors: [{ pointer: '/repositories/acme/web/project', message: 'Too long.' }]
        })
        await render()

        await save()
        await click('acme/web: Too long.')

        expect(container.querySelector('[role="alert"] li')?.textContent).toBe('acme/web: Too long.')
        expect(document.activeElement).toBe(control(2, 'Project'))
        expect(text()).not.toContain('Saved.')
    })

    it('takes nothing while it saves', async () => {
        let release = () => {}
        server.held = new Promise((resolve) => {
            release = resolve
        })
        await render()

        await save()
        expect(shut(named(1))).toBe(true)

        release()
        await settle()
        expect(shut(named(1))).toBe(false)
    })

    it('follows a newer read while nothing is written, one that could not be read at first too', async () => {
        server.settings = saved({ readable: false, repositories: {} }, tag('c'))
        await render()
        expect(text()).toContain('cannot be read')

        server.settings = saved()
        await readAgain()

        expect(named(1).value).toBe('acme/web')
        expect(text()).not.toContain('cannot be read')
        expect(text()).not.toContain(newer)
    })

    it('keeps what is written, says that a newer one arrived, and saves over what it read', async () => {
        await render()
        await fill(named(1), 'acme/mine')

        server.settings = saved(
            { repositories: { 'acme/theirs': { project: 'web', artifactField: {} } } },
            tag('c')
        )
        await readAgain()
        expect(named(1).value).toBe('acme/mine')
        expect(text()).toContain(newer)

        server.put = problem(412, 'legacy_shim.changed', 'The repositories were saved again after.')
        await save()
        expect(puts()[0]?.headers['if-match']).toBe(tag('a'))
        expect(alerts()).toContain('The repositories were saved again after.')
        expect(named(1).value).toBe('acme/mine')

        await click('Show what they saved, and drop what you wrote')
        expect(named(1).value).toBe('acme/theirs')
        expect(text()).not.toContain(newer)
        // What the refusal asked for is done: it goes, and the reader is at what arrived.
        expect(alerts()).toEqual([])
        expect(document.activeElement).toBe(named(1))
    })

    const theirs = () =>
        saved({ repositories: { 'acme/theirs': { project: 'web', artifactField: {} } } }, tag('c'))
    const reads = () =>
        server.requests.filter(({ method, url }) => method === 'GET' && url === '/api/v1/legacy-release')

    it('no longer says "Saved." once a newer read has replaced the rows', async () => {
        await render()
        await fill(named(1), 'acme/mine')
        await save()
        expect(text()).toContain('Saved.')

        server.settings = theirs()
        await readAgain()

        expect(named(1).value).toBe('acme/theirs')
        expect(text()).not.toContain('Saved.')
    })

    it('drops a refusal once what arrived has replaced rows nobody wrote on', async () => {
        await render()
        server.put = problem(412, 'legacy_shim.changed', 'The repositories were saved again after.')
        server.settings = theirs()

        await save()

        expect(named(1).value).toBe('acme/theirs')
        expect(alerts()).toEqual([])
    })

    it.each(['answer', 'gateway'] as const)(
        'takes a save as saved when its %s is lost and it is what is stored',
        async (drop) => {
            server.drop = drop
            await render()
            await fill(named(1), 'acme/mine')

            await save()

            expect(text()).toContain('Saved.')
            expect(alerts()).toEqual([])
            expect(text()).not.toContain(newer)
            // The next one goes over what is there now.
            server.drop = null
            await fill(named(1), 'acme/again')
            await save()
            expect(puts()[1]?.headers['if-match']).toBe(tag('b'))
        }
    )

    it('says what failed when the save never arrived', async () => {
        server.drop = 'request'
        await render()
        await fill(named(1), 'acme/mine')

        await save()

        expect(alerts()).toEqual(['Failed to fetch'])
        expect(text()).not.toContain('Saved.')
        expect(named(1).value).toBe('acme/mine')
    })

    it('says what failed when what is stored cannot be read either', async () => {
        server.drop = 'answer'
        await render()
        await fill(named(1), 'acme/mine')
        server.unreadable = problem(500, 'x', 'Not now.')

        await save()

        expect(alerts()).toContain('Failed to fetch')
        expect(text()).not.toContain('Saved.')
    })

    it('does not read again after a plain refusal', async () => {
        await render()
        await fill(named(1), 'acme/mine')
        server.put = problem(422, 'validation.failed', 'Fix what is listed and save again.')
        const before = reads().length

        await save()

        expect(reads()).toHaveLength(before)
    })

    it('shows the repositories the save answered', async () => {
        await render()
        await fill(named(1), 'acme/mine')
        const stored = { 'acme/stored': { project: 'web', artifactField: {} } }
        server.put = { status: 200, body: { repositories: stored }, etag: tag('b') }
        // Nothing read afterwards takes their place.
        server.unreadable = problem(500, 'x', 'Not now.')

        await save()

        expect(named(1).value).toBe('acme/stored')
    })

    it.each([
        [412, 'saved since'],
        [428, 'no version sent']
    ])('reads again after a %d, so that it can say what arrived', async (status, why) => {
        await render()
        await fill(named(1), 'acme/mine')
        server.put = problem(status, 'legacy_shim.changed', why)
        server.settings = saved({ repositories: {} }, tag('c'))

        await save()

        expect(alerts()).toContain(why)
        expect(text()).toContain(newer)
        expect(named(1).value).toBe('acme/mine')
    })

    it.each([`W/${tag('a')}`, `"${'a'.repeat(64)}-gzip"`])(
        'sends Grant its own ETag back though a proxy made it %s',
        async (etag) => {
            server.settings = saved({}, etag)
            await render()

            await save()

            expect(puts()[0]?.headers['if-match']).toBe(tag('a'))
        }
    )

    it.each([null, '"changed-by-a-proxy"'])('cannot save when the answer has the ETag %s', async (etag) => {
        server.settings = saved({}, etag)
        await render()

        await save()

        expect(puts()).toEqual([])
        expect(alerts()[0]).toContain('no usable ETag')
    })

    it('keeps the fields in sight when a later read of the configuration fails', async () => {
        await render()

        server.config = problem(400, 'x', 'The configuration could not be read.')
        await readAgain(['config'])

        expect(alerts()).toContain('The configuration could not be read.')
        expect(control(1, 'Artifact of Web app').value).toBe('image')
    })

    it('says what is kept when the configuration was never read', async () => {
        server.config = problem(400, 'x', 'The configuration could not be read.')
        await render()

        expect(text()).toContain('Kept as saved: the artifact of web goes to image.')
    })

    it('asks before leaving with changes not saved', async () => {
        const confirm = vi.fn(() => false)
        vi.stubGlobal('confirm', confirm)
        await render()
        await fill(named(1), 'acme/mine')

        await act(async () => void router.navigate({ to: '/' }))
        await settle()
        expect(named(1).value).toBe('acme/mine')
        expect(confirm).toHaveBeenCalledOnce()

        confirm.mockReturnValue(true)
        await act(async () => void router.navigate({ to: '/' }))
        await settle()
        expect(rows()).toEqual([])
    })
})

describe('the link on the Organizations page', () => {
    const link = () => container.querySelector('a[href="/older-release-route"]')
    const asked = () => server.requests.filter((request) => request.url === '/api/v1/legacy-release')

    it('is there for whom the server gives the settings, asked for the organization shown', async () => {
        await render('/organizations')

        expect(link()?.textContent).toBe('Older release route')
        expect(asked()[0]?.headers).toMatchObject({ 'x-grant-organization': 'o-1', 'x-grant-viewer': 'u-1' })
    })

    it('is not left from the owner for another who signs in, who is asked about anew', async () => {
        await render('/organizations')
        // An admin, who manages the organization and is no owner.
        server.user = other
        server.settings = problem(403, 'auth.forbidden', forbidden)

        await readAgainAll('me')

        expect(link()).toBeNull()
        expect(alerts()).toEqual([])
    })

    it.each([403, 404])('goes when the server answers %d later', async (status) => {
        await render('/organizations')
        server.settings = problem(status, 'x', 'No.')

        await readAgainAll('older-release-route')

        expect(link()).toBeNull()
        expect(alerts()).toEqual([])
    })

    it.each([403, 404])('is not there when the server answers %d, and says nothing', async (status) => {
        server.settings = problem(status, 'x', 'No.')
        await render('/organizations')

        expect(link()).toBeNull()
        expect(alerts()).toEqual([])
    })

    it('says what went wrong with any other refusal', async () => {
        server.settings = problem(400, 'x', 'The settings could not be asked for.')
        await render('/organizations')

        expect(link()).toBeNull()
        expect(alerts()).toEqual(['The settings could not be asked for.'])
    })

    it('is not asked for by someone who manages no organization', async () => {
        server.permissions = ['token.manage']
        await render('/organizations')

        expect(asked()).toEqual([])
        expect(link()).toBeNull()
    })
})

describe('the older release route in Thai', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    const thaiSave = () =>
        [...container.querySelectorAll('button')].find((each) => each.textContent === 'บันทึก Secret') as
            | HTMLButtonElement
            | undefined

    it('says a secret nobody set in Thai', async () => {
        server.settings = saved({ secret: null })
        await chooseLocale('th')
        await render()

        expect(text()).toContain('เส้นทางรับ Release แบบเก่า')
        expect(text()).toContain('ยังไม่ได้ตั้ง ทุกคำขอจะถูกปฏิเสธจนกว่าจะตั้ง')
        expect(thaiSave()).toBeDefined()
    })

    it('keeps a typed secret when the language switches', async () => {
        await chooseLocale('th')
        await render()
        expect(text()).toContain('Secret ที่ใช้ร่วมกัน')

        await type(SECRET)
        expect(secretField().value).toBe(SECRET)

        await chooseLocale('en', false)
        await settle()
        expect(text()).toContain('Shared secret')
        expect(secretField().value).toBe(SECRET)
        expect(saveButton()).toBeDefined()
    })

    it('passes on the server words of a refused save', async () => {
        server.secret = problem(400, 'legacy_shim.invalid', 'The secret is too short.')
        await chooseLocale('th')
        await render()
        await type(SECRET)
        await act(async () => thaiSave()?.click())
        await settle()

        expect(text()).toContain('The secret is too short.')
        expect(thaiSave()).toBeDefined()
    })

    it('says in Thai what is wrong with a secret the server refuses', async () => {
        server.secret = problem(422, 'validation.failed', 'Fix what is listed and save again.', {
            words: { id: 'validation.failed.older_release' },
            errors: [
                {
                    pointer: '/value',
                    message: 'At least 32 characters',
                    words: { id: 'validation.older_release.short', params: { min: 32 } }
                }
            ]
        })
        await chooseLocale('th')
        await render()
        await type('short')
        await act(async () => thaiSave()?.click())
        await settle()

        expect(container.querySelector('[role="alert"] li')?.textContent).toBe('ยาวอย่างน้อย 32 อักขระ')
        expect(text()).toContain('แก้ตามที่ระบุ แล้วบันทึกอีกครั้ง')
    })

    it('says the repositories form in Thai, and keeps a typed name when switching', async () => {
        await chooseLocale('th')
        await render()

        expect(text()).toContain('repository ที่ไปป์ไลน์ส่ง')
        expect(rows()[0]?.querySelector('legend')?.textContent).toBe('Repository 1')
        const name = rows()[0]?.querySelector('input') as HTMLInputElement
        await fill(name, 'acme/mine')
        expect(name.value).toBe('acme/mine')

        await chooseLocale('en', false)
        await settle()
        expect(text()).toContain('The repository a pipeline sends')
        expect((rows()[0]?.querySelector('input') as HTMLInputElement | null)?.value).toBe('acme/mine')
    })

    it('passes on the server words of a refused repositories save', async () => {
        server.put = problem(422, 'validation.failed', 'Fix what is listed and save again.')
        await chooseLocale('th')
        await render()
        await act(async () =>
            [...container.querySelectorAll('button')]
                .find((each) => each.textContent === 'บันทึก Repositories')
                ?.click()
        )
        await settle()

        expect(text()).toContain('Fix what is listed and save again.')
    })
})
