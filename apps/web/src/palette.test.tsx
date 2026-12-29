// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The command palette: what it offers, what it asks for only once open, and the keys it takes.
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
import type { Me } from './api.ts'
import { chooseLocale } from './i18n.ts'
import { OrgGate } from './org-gate.tsx'
import { CommandPalette } from './palette.tsx'
import { Frame } from './shell.tsx'
import { Page } from './ui.tsx'

const requests: string[] = []
const organizationHeaders: Array<string | null> = []
const baseDocument = {
    project: { slug: 'web', name: 'Web' },
    actions: [
        { id: 'deploy', label: 'Deploy' },
        { id: 'smoke', label: 'Smoke' }
    ],
    rules: [
        { id: 'patch', name: 'Patches' },
        { id: 'night', name: 'Night' }
    ],
    releaseTypes: []
}
let publishedDocument = baseDocument
let draftDocument: Record<string, unknown> | null = null
let projectPermissions: string[] = []
let meWorking: string | null = 'o-1'
let meUser = 'u-1'
let passkey = false
let projectName = 'Web'
type Failure = { status: number; body: Record<string, unknown> }
let failures: Record<string, Failure> = {}
let holdProjects: { promise: Promise<void>; release: () => void } | null = null
let holdAccess: { promise: Promise<void>; release: () => void } | null = null
const release = { id: 'r-1', tag: 'web-v1.0.0', status: 'ready', type: 'web' }

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', ...headers }
    })
const fail = (
    path: string,
    status = 500,
    body: Record<string, unknown> = { code: 'internal', detail: 'It broke.' }
) => {
    failures[path] = { status, body }
}

async function respond(url: string): Promise<Response> {
    requests.push(url)
    const path = url.split('?')[0] as string
    const failed = failures[path]
    if (failed) return json(failed.status, failed.body)
    if (url === '/api/v1/meta') return json(200, { auth: { passkey, providers: [] } })
    if (url === '/api/v1/me') {
        const other = meUser !== 'u-1'

        return json(200, {
            user: { id: meUser, email: `${meUser}@acme.test`, name: other ? 'Bob' : 'Alice' },
            organizations: other
                ? [{ id: 'o-2', name: 'Beta', slug: 'beta' }]
                : meWorking === 'o-2'
                  ? [
                        { id: 'o-1', name: 'Acme', slug: 'acme' },
                        { id: 'o-2', name: 'Beta', slug: 'beta' }
                    ]
                  : [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
            workingOrganizationId: meWorking,
            permissions: ['token.manage']
        })
    }
    if (url === '/api/v1/projects/web/me') {
        await holdAccess?.promise

        return json(200, { permissions: projectPermissions })
    }
    if (url.startsWith('/api/v1/projects?')) {
        await holdProjects?.promise
        return json(200, { items: [{ id: 'p-1', slug: 'web', name: projectName }] })
    }
    if (url === '/api/v1/projects/web/config') {
        return json(200, { revisionId: 'r-1', number: 1, publishedAt: null, document: publishedDocument })
    }
    if (url === '/api/v1/projects/web/config/draft') {
        if (!draftDocument) return json(404, { code: 'config.no_draft', detail: 'There is no draft.' })
        return json(
            200,
            {
                id: 'd-1',
                status: 'draft',
                draftVersion: 1,
                baseRevisionId: 'r-1',
                editors: ['u-1'],
                changeSummary: null,
                rejection: null,
                document: draftDocument
            },
            { etag: '"d-1.1"' }
        )
    }
    if (url.startsWith('/api/v1/projects/web/releases')) {
        return json(200, { items: [release], nextCursor: null })
    }
    return json(404, { code: 'not_found', detail: 'Nothing.' })
}

let container: HTMLDivElement
let root: Root
let queries: QueryClient
let router: ReturnType<typeof createRouter>

async function settle() {
    for (let round = 0; round < 12; round += 1) {
        await act(() => new Promise((resolve) => setTimeout(resolve, 5)))
    }
}

async function render(path = '/projects/web') {
    const rootRoute = createRootRoute({ component: Frame })
    const page = (name: string) => () => <Page title={name}>{name}</Page>
    const tree = rootRoute.addChildren([
        createRoute({ getParentRoute: () => rootRoute, path: '/', component: page('Home') }),
        createRoute({ getParentRoute: () => rootRoute, path: '/projects', component: page('Projects') }),
        createRoute({ getParentRoute: () => rootRoute, path: '/projects/$project', component: page('Web') }),
        createRoute({
            getParentRoute: () => rootRoute,
            path: '/projects/$project/releases',
            component: page('Releases')
        }),
        createRoute({
            getParentRoute: () => rootRoute,
            path: '/account/passkeys',
            component: page('Passkeys')
        }),
        createRoute({
            getParentRoute: () => rootRoute,
            path: '/typing',
            component: () => <input aria-label="A box" />
        }),
        createRoute({
            getParentRoute: () => rootRoute,
            path: '/dialog',
            component: () => <dialog open>Open</dialog>
        }),
        createRoute({
            getParentRoute: () => rootRoute,
            path: '/gated',
            component: () => <OrgGate title="Gated">{() => <Page title="Gated">Gated</Page>}</OrgGate>
        }),
        createRoute({
            getParentRoute: () => rootRoute,
            path: '/pinned',
            component: () => (
                <CommandPalette
                    me={
                        (queries.getQueryData(['me']) as Me | undefined) ?? {
                            user: { id: 'u-1', email: 'alice@acme.test', name: 'Alice' },
                            organizations: [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
                            activeOrganizationId: 'o-1',
                            workingOrganizationId: 'o-1',
                            permissions: ['token.manage']
                        }
                    }
                    project="web"
                    organization={{ id: 'o-1', name: 'Acme', viewer: 'u-1' }}
                    onClose={() => {}}
                />
            )
        })
    ])
    router = createRouter({ routeTree: tree, history: createMemoryHistory({ initialEntries: [path] }) })
    await act(async () =>
        root.render(
            <QueryClientProvider client={queries}>
                <RouterProvider router={router} />
            </QueryClientProvider>
        )
    )
    await settle()
}

const key = async (init: KeyboardEventInit, target: Element = document.body) =>
    act(async () => {
        target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init }))
    })

const palette = () => document.querySelector('dialog.palette') as HTMLDialogElement | null
const option = (label: string) =>
    [...(palette()?.querySelectorAll('[role="option"]') ?? [])].find(
        (each) => each.querySelector('.palette__name')?.textContent === label
    )
const labels = () =>
    [...(palette()?.querySelectorAll('[role="option"] .palette__name') ?? [])].map((each) => each.textContent)
const selected = () =>
    palette()?.querySelector('[role="option"][aria-selected="true"] .palette__name')?.textContent
const combobox = () => document.querySelector('[role="combobox"]') as HTMLInputElement
const clickClose = async () => {
    const button = palette()?.querySelector('button[aria-label="Close"]') as HTMLElement | null
    await act(async () => button?.click())
}
const typeQuery = async (text: string) => {
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(combobox(), text)
        combobox().dispatchEvent(new Event('input', { bubbles: true }))
    })
    await settle()
}
const openByButton = async () => {
    const button = document.querySelector('button[aria-label^="Search or go to…"]') as HTMLElement
    await act(async () => button.click())
    await settle()
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        organizationHeaders.push(new Headers(init?.headers).get('x-grant-organization'))

        return respond(url)
    })
    requests.length = 0
    organizationHeaders.length = 0
    failures = {}
    publishedDocument = baseDocument
    draftDocument = null
    projectPermissions = []
    meWorking = 'o-1'
    passkey = false
    projectName = 'Web'
    meUser = 'u-1'
    holdProjects = null
    holdAccess = null
    queries = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
})

afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
})

describe('the command palette', () => {
    it('opens with Control K and the frame button, and asks for nothing before that', async () => {
        await render()
        // The menu reads the project's roles for its Audit entry; nothing else of the project is read.
        expect(
            requests.filter((url) => url.includes('/projects') && !url.endsWith('/projects/web/me'))
        ).toEqual([])

        await key({ key: 'k', ctrlKey: true })
        for (let round = 0; round < 100 && !palette(); round += 1) {
            await act(() => new Promise((resolve) => setTimeout(resolve, 5)))
        }
        await settle()

        expect(palette()).not.toBeNull()
        expect([...requests].some((url) => url.startsWith('/api/v1/projects?'))).toBe(true)
        expect(option('Web')).not.toBeUndefined()
        expect(palette()?.textContent).toContain('Projects')
        expect(option('Deploy')).not.toBeUndefined()
        expect(option('Patches')).not.toBeUndefined()
        expect(option('web-v1.0.0')).not.toBeUndefined()

        await clickClose()
        await settle()
        expect(palette()).toBeNull()
    })

    it('is a native modal dialog, and returns the focus to its opener', async () => {
        await render()
        const open = document.querySelector('button[aria-label^="Search or go to…"]') as HTMLElement
        await act(async () => open.focus())
        await openByButton()

        const dialog = palette()
        expect(dialog?.tagName).toBe('DIALOG')
        expect(dialog?.open).toBe(true)
        expect(dialog?.getAttribute('aria-label')).toBe('Search or go to…')

        await clickClose()
        await settle()
        expect(palette()).toBeNull()
        expect(document.activeElement).toBe(open)
    })

    it('names the button and the field as going somewhere, with the right key hint', async () => {
        await render()
        const button = document.querySelector('button[aria-label^="Search or go to…"]') as HTMLElement
        expect(button.textContent).toContain('Search or go to…')
        expect(button.textContent).toContain('Ctrl K')
        expect(button.textContent).not.toContain('⌘')

        await openByButton()
        expect(combobox().getAttribute('aria-label')).toBe('Search or go to…')
        expect(combobox().getAttribute('placeholder')).toBe('Find a page, project, action, rule or release')
        expect(palette()?.textContent).not.toContain('Nothing runs from here')
    })

    it('is a combobox over a listbox, with arrows, Home, End and a result count', async () => {
        await render()
        await key({ key: 'k', metaKey: true })
        await settle()

        const box = combobox()
        expect(box.getAttribute('aria-controls')).toBeTruthy()
        expect(palette()?.querySelector('[role="listbox"]')).not.toBeNull()
        expect(palette()?.textContent).toMatch(/\d+ results?/)

        const all = [...(palette()?.querySelectorAll('[role="option"]') ?? [])]
        const first = all[0]?.getAttribute('id')
        const last = all.at(-1)?.getAttribute('id')
        await key({ key: 'ArrowDown' }, box)
        expect(palette()?.querySelector('[role="option"][aria-selected="true"]')?.getAttribute('id')).toBe(
            all[1]?.getAttribute('id')
        )
        await key({ key: 'ArrowUp' }, box)
        expect(palette()?.querySelector('[role="option"][aria-selected="true"]')?.getAttribute('id')).toBe(
            first
        )
        await key({ key: 'End' }, box)
        expect(palette()?.querySelector('[role="option"][aria-selected="true"]')?.getAttribute('id')).toBe(
            last
        )
        await key({ key: 'Home' }, box)
        expect(palette()?.querySelector('[role="option"][aria-selected="true"]')?.getAttribute('id')).toBe(
            first
        )
    })

    it('moves the highlight in the order the options are drawn, across groups', async () => {
        await render()
        await key({ key: 'k', ctrlKey: true })
        await settle()
        await typeQuery('p')

        const drawn = labels()
        expect(drawn.length).toBeGreaterThan(3)
        // The matches stand in more than one group.
        const groups = [...(palette()?.querySelectorAll('.palette__group > p') ?? [])].map(
            (each) => each.textContent
        )
        expect(groups.length).toBeGreaterThan(1)

        const visited: Array<string | null | undefined> = []
        for (let at = 1; at < Math.min(drawn.length, 6); at += 1) {
            await key({ key: 'ArrowDown' }, combobox())
            visited.push(selected())
        }
        expect(visited).toEqual(drawn.slice(1, 6))
        await key({ key: 'End' }, combobox())
        expect(selected()).toBe(drawn.at(-1))
        await key({ key: 'Home' }, combobox())
        expect(selected()).toBe(drawn[0])
    })

    it('puts this project first, then projects, then elsewhere, with no query', async () => {
        await render()
        await key({ key: 'k', ctrlKey: true })
        await settle()

        expect(
            [...(palette()?.querySelectorAll('.palette__group > p') ?? [])].map((each) => each.textContent)
        ).toEqual(['This project', 'Projects', 'Elsewhere'])
    })

    it('scrolls the highlighted option into view for the arrows, not the mouse', async () => {
        await render()
        await key({ key: 'k', ctrlKey: true })
        await settle()
        const previous = HTMLElement.prototype.scrollIntoView
        const calls: Array<{ el: HTMLElement; options: unknown }> = []
        HTMLElement.prototype.scrollIntoView = function (this: HTMLElement, options?: ScrollIntoViewOptions) {
            calls.push({ el: this, options })
        } as typeof HTMLElement.prototype.scrollIntoView
        try {
            const drawn = labels()
            expect(drawn.length).toBeGreaterThan(2)
            await key({ key: 'ArrowDown' }, combobox())
            expect(calls).toHaveLength(1)
            expect(calls[0]?.options).toEqual({ block: 'nearest' })
            expect(calls[0]?.el.textContent).toContain(drawn[1] as string)

            const other = [...(palette()?.querySelectorAll('[role="option"]') ?? [])][2] as HTMLElement
            await act(async () => {
                other.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: null }))
            })
            expect(calls).toHaveLength(1)
        } finally {
            HTMLElement.prototype.scrollIntoView = previous
        }
    })

    it('holds the selected item, not its place, as results arrive', async () => {
        projectName = 'Aaron'
        let releaseProjects = () => {}
        holdProjects = {
            promise: new Promise<void>((resolve) => {
                releaseProjects = resolve
            }),
            release: () => releaseProjects()
        }
        await render()
        await key({ key: 'k', ctrlKey: true })
        await settle()
        await typeQuery('a')
        const before = labels()
        expect(before.length).toBeGreaterThan(1)

        await key({ key: 'End' }, combobox())
        const held = selected()
        expect(held).toBeTruthy()
        const id = palette()?.querySelector('[role="option"][aria-selected="true"]')?.getAttribute('id')

        holdProjects?.release()
        await settle()

        expect(labels().length).toBeGreaterThan(before.length)
        expect(selected()).toBe(held)
        expect(
            palette()?.querySelector('[role="option"][aria-selected="true"]')?.getAttribute('id')
        ).not.toBe(id)
    })

    it('opens over a text box, but not over another dialog, and ignores Enter while composing', async () => {
        await render('/typing')
        const box = document.querySelector('[aria-label="A box"]') as HTMLInputElement
        await act(async () => box.focus())
        await key({ key: 'k', ctrlKey: true }, box)
        await settle()
        expect(palette()).not.toBeNull()

        await key({ key: 'Escape' }, combobox())
        await settle()
        expect(palette()).toBeNull()
        expect(document.activeElement).toBe(box)

        await key({ key: 'k', ctrlKey: true }, box)
        await settle()
        expect(palette()).not.toBeNull()

        await typeQuery('web')
        await key({ key: 'Enter', isComposing: true }, combobox())
        await settle()
        expect(palette()).not.toBeNull()
        expect(router.state.location.pathname).toBe('/typing')

        await key({ key: 'Enter' }, combobox())
        await settle()
        expect(router.state.location.pathname).toBe('/projects/web')

        await render('/dialog')
        await key({ key: 'k', ctrlKey: true })
        await settle()
        expect(palette()).toBeNull()
    })

    it('says it is loading only for an answer that was asked for', async () => {
        let release = () => {}
        holdProjects = {
            promise: new Promise<void>((resolve) => {
                release = resolve
            }),
            release: () => release()
        }
        await render()
        await key({ key: 'k', ctrlKey: true })
        await act(async () => new Promise((resolve) => setTimeout(resolve, 10)))
        expect(palette()?.textContent).toContain('Loading projects…')
        holdProjects.release()
        await settle()
    })

    it('says nothing is loading on a page without a project', async () => {
        await render('/projects')
        await key({ key: 'k', ctrlKey: true })
        await settle()

        expect(palette()?.textContent).not.toContain('Loading this project’s actions and rules')
        expect(palette()?.textContent).not.toContain('Loading this project’s draft')
        expect(palette()?.textContent).not.toContain('Loading releases')
        expect(requests.some((url) => url.includes('/config') || url.includes('/releases'))).toBe(false)
    })

    it('uses the project’s own access to read the draft a member may build', async () => {
        projectPermissions = ['project.configure']
        draftDocument = {
            project: { slug: 'web', name: 'Web' },
            actions: [{ id: 'draft', label: 'Draft action' }],
            rules: [],
            releaseTypes: []
        }
        await render()
        await key({ key: 'k', ctrlKey: true })
        await settle()

        expect(requests.some((url) => url.includes('/projects/web/me'))).toBe(true)
        expect(requests.some((url) => url.includes('/config/draft'))).toBe(true)
        expect(option('Draft action')).not.toBeUndefined()
        expect(option('Deploy')).toBeUndefined()
    })

    it('does not use a cached draft when the project access does not allow it', async () => {
        draftDocument = {
            project: { slug: 'web', name: 'Web' },
            actions: [{ id: 'draft', label: 'Draft action' }],
            rules: [],
            releaseTypes: []
        }
        queries.setQueryData(['draft', 'o-1', 'web'], {
            draft: {
                id: 'd-1',
                status: 'draft',
                draftVersion: 1,
                baseRevisionId: 'r-1',
                editors: ['u-1'],
                changeSummary: null,
                rejection: null,
                document: draftDocument
            },
            etag: '"d-1.1"'
        })
        await render()
        await key({ key: 'k', ctrlKey: true })
        await settle()

        expect(requests.some((url) => url.includes('/config/draft'))).toBe(false)
        expect(option('Draft action')).toBeUndefined()
    })

    it('keeps the releases page’s loaded pages when it reads the latest releases', async () => {
        const pageKey = ['releases', 'o-1', 'web', { status: ['ready', 'building'] }]
        queries.setQueryData(pageKey, {
            pages: [
                { items: [release], nextCursor: 'c1' },
                { items: [{ ...release, id: 'r-2', tag: 'web-v0.9.0' }], nextCursor: null }
            ],
            pageParams: [null, 'c1']
        })
        await render()
        await key({ key: 'k', ctrlKey: true })
        await settle()

        expect(requests.some((url) => url.includes('/releases'))).toBe(true)
        expect((queries.getQueryData(pageKey) as { pages: unknown[] }).pages).toHaveLength(2)
    })

    it('shows the message, hint and one Try again of a failed read, and tries it again', async () => {
        fail('/api/v1/projects', 503, {
            code: 'internal',
            detail: 'Projects are down.',
            hint: 'Wait a moment and try again.'
        })
        await render()
        await key({ key: 'k', ctrlKey: true })
        await settle()

        const text = palette()?.textContent ?? ''
        expect(text).toContain('Could not read projects.')
        expect(text).toContain('Projects are down.')
        expect(text).toContain('Wait a moment and try again.')
        expect(text.split('Try again')).toHaveLength(2)

        delete failures['/api/v1/projects']
        await act(async () => {
            const button = [...(palette()?.querySelectorAll('button') ?? [])].find(
                (each) => each.textContent === 'Try again'
            ) as HTMLButtonElement
            button.click()
        })
        await settle()
        expect(palette()?.textContent).not.toContain('Could not read projects.')
        expect(option('Web')).not.toBeUndefined()
    })

    it.each([
        ['releases', '/api/v1/projects/web/releases'],
        ['this project’s actions and rules', '/api/v1/projects/web/config']
    ])('says a failed %s read and offers one Try again', async (what, path) => {
        fail(path, 500, { code: 'internal', detail: 'It broke.' })
        await render()
        await key({ key: 'k', ctrlKey: true })
        await settle()

        const text = palette()?.textContent ?? ''
        expect(text).toContain(`Could not read ${what}.`)
        expect(text).toContain('It broke.')
        expect(text.split('Try again')).toHaveLength(2)
    })

    it('says a failed draft read and shows the published names as published', async () => {
        projectPermissions = ['project.configure']
        publishedDocument = {
            ...baseDocument,
            actions: [{ id: 'pub', label: 'Published action' }],
            rules: []
        }
        fail('/api/v1/projects/web/config/draft', 500, {
            code: 'internal',
            detail: 'The draft could not be read.',
            hint: 'Open the draft page.'
        })
        await render()
        await key({ key: 'k', ctrlKey: true })
        await settle()

        const text = palette()?.textContent ?? ''
        expect(text).toContain('Could not read this project’s draft.')
        expect(text).toContain('The draft could not be read.')
        expect(text).toContain('Open the draft page.')
        expect(text).toContain('as published')
        expect(option('Published action')).not.toBeUndefined()
    })

    it('does not blame the published config when the draft supplied the actions', async () => {
        projectPermissions = ['project.configure']
        draftDocument = {
            ...baseDocument,
            actions: [{ id: 'draft', label: 'Draft action' }],
            rules: []
        }
        fail('/api/v1/projects/web/config', 500, { code: 'internal', detail: 'It broke.' })
        await render()
        await key({ key: 'k', ctrlKey: true })
        await settle()

        expect(option('Draft action')).not.toBeUndefined()
        expect(palette()?.textContent).not.toContain('Could not read this project’s actions and rules.')
    })

    it('offers organization-independent pages when no organization is worked in', async () => {
        meWorking = null
        passkey = true
        await render('/account/passkeys')
        await key({ key: 'k', ctrlKey: true })
        await settle()

        expect(option('Passkeys')).not.toBeUndefined()
        expect(palette()?.textContent).not.toContain('Loading projects')
    })

    it('asks who is signed in again when a read is refused as another session', async () => {
        fail('/api/v1/projects', 409, {
            code: 'auth.session_changed',
            detail: 'Someone else is signed in.'
        })
        await render()
        const invalidate = vi.spyOn(queries, 'invalidateQueries')
        await key({ key: 'k', ctrlKey: true })
        await settle()

        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['me'] })
    })

    it('offers each action and rule once when the draft holds twins', async () => {
        publishedDocument = {
            ...baseDocument,
            actions: [
                { id: 'deploy', label: 'First deploy' },
                { id: 'deploy', label: 'Second deploy' }
            ],
            rules: [
                { id: 'patch', name: 'First rule' },
                { id: 'patch', name: 'Second rule' }
            ]
        }
        await render()
        await key({ key: 'k', ctrlKey: true })
        await settle()

        expect(labels().filter((each) => each === 'First deploy')).toHaveLength(1)
        expect(option('Second deploy')).toBeUndefined()
        expect(labels().filter((each) => each === 'First rule')).toHaveLength(1)
        expect(option('Second rule')).toBeUndefined()
    })

    it('says when nothing is found', async () => {
        await render()
        await key({ key: 'k', ctrlKey: true })
        await settle()
        await typeQuery('nothing-at-all')

        expect(palette()?.textContent).toContain('Nothing is called “nothing-at-all”.')
        expect(palette()?.textContent).toContain('0 results')
        expect(combobox().getAttribute('aria-expanded')).toBe('false')
        expect(combobox().getAttribute('aria-controls')).toBeNull()
    })

    it('follows the menu when the same person switches the working organization', async () => {
        await render('/gated')
        meWorking = 'o-2'
        await act(async () => queries.invalidateQueries({ queryKey: ['me'] }))
        await settle()
        await openByButton()
        await settle()

        expect(organizationHeaders).toContain('o-2')
        expect(organizationHeaders).not.toContain('o-1')
    })

    it('shows no failure or Try again of a stopped pinned organization', async () => {
        fail('/api/v1/projects/web/config', 500, { code: 'internal', detail: 'It broke.' })
        await render('/pinned')
        await settle()
        expect(palette()?.textContent).toContain('Could not read this project’s actions and rules')
        const before = organizationHeaders.filter((each) => each === 'o-1').length

        meWorking = 'o-2'
        await act(async () => queries.invalidateQueries({ queryKey: ['me'] }))
        await settle()

        expect(palette()?.textContent).not.toContain('Could not read')
        expect(palette()?.textContent).not.toContain('Try again')
        expect(organizationHeaders.filter((each) => each === 'o-1')).toHaveLength(before)
    })

    it('offers only what this person may open', async () => {
        await render()
        await openByButton()

        expect(palette()?.textContent).toContain('API tokens')
        expect(palette()?.textContent).not.toContain('Passkeys')
    })

    it('follows the working organization, and asks nothing of the page’s pinned one, when someone else signs in', async () => {
        queries.setQueryData(['projects', 'o-1'], [{ id: 'secret', slug: 'secret', name: 'Secret project' }])
        await render('/gated')
        expect(document.querySelector('.side')).not.toBeNull()

        meUser = 'u-2'
        meWorking = 'o-2'
        await act(async () => queries.invalidateQueries({ queryKey: ['me'] }))
        await settle()
        await openByButton()
        await settle()

        expect(organizationHeaders).toContain('o-2')
        expect(organizationHeaders).not.toContain('o-1')
        expect(option('Secret project')).toBeUndefined()
        expect(palette()?.textContent).toContain('Projects')
    })

    it('waits to know the project’s access before it offers the published actions', async () => {
        let release = () => {}
        holdAccess = {
            promise: new Promise<void>((resolve) => {
                release = resolve
            }),
            release: () => release()
        }
        await render()
        await openByButton()
        await act(() => new Promise((resolve) => setTimeout(resolve, 10)))

        expect(palette()?.textContent).toContain('Loading this project’s access…')
        expect(option('Deploy')).toBeUndefined()
        expect(requests.some((url) => url.includes('/config'))).toBe(false)

        holdAccess.release()
        await settle()

        expect(option('Deploy')).not.toBeUndefined()
    })

    it('says a failed project access read, and tries it again', async () => {
        fail('/api/v1/projects/web/me', 500, {
            code: 'internal',
            detail: 'The roles could not be read.'
        })
        await render()
        await openByButton()

        const text = palette()?.textContent ?? ''
        expect(text).toContain('Could not read this project’s access.')
        expect(text).toContain('The roles could not be read.')
        expect(text).toContain('Try again')
        expect(option('Deploy')).toBeUndefined()
        expect(requests.some((url) => url.includes('/config'))).toBe(false)

        delete failures['/api/v1/projects/web/me']
        await act(async () => {
            const button = [...(palette()?.querySelectorAll('button') ?? [])].find(
                (each) => each.textContent === 'Try again'
            ) as HTMLButtonElement
            button.click()
        })
        await settle()

        expect(palette()?.textContent).not.toContain('Could not read this project’s access.')
        expect(option('Deploy')).not.toBeUndefined()
    })

    it('keeps every key an input method is composing, the dialog’s native Escape as well', async () => {
        await render()
        await openByButton()
        await typeQuery('p')
        const first = selected()

        await key({ key: 'ArrowDown', isComposing: true }, combobox())
        expect(selected()).toBe(first)

        await act(async () => {
            combobox().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
        })
        const composing = new Event('cancel', { cancelable: true })
        await act(async () => {
            palette()?.dispatchEvent(composing)
        })
        expect(composing.defaultPrevented).toBe(true)
        expect(palette()).not.toBeNull()
        const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        await act(async () => combobox().dispatchEvent(esc))
        expect(esc.defaultPrevented).toBe(false)
        expect(palette()).not.toBeNull()

        await act(async () => {
            combobox().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
        })
        const done = new Event('cancel', { cancelable: true })
        await act(async () => {
            palette()?.dispatchEvent(done)
        })
        expect(done.defaultPrevented).toBe(false)
    })

    it('closes when the address moves under it, as Back does', async () => {
        await render('/projects/web')
        await openByButton()
        expect(palette()).not.toBeNull()

        await act(async () => router.navigate({ to: '/projects' }))
        await settle()

        expect(palette()).toBeNull()
    })
})

describe('the command palette in Thai', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('says its own words, its groups, a result count and a release state in Thai', async () => {
        await chooseLocale('th')
        await render('/projects/web')

        const open = document.querySelector('button[aria-label^="ค้นหาหรือไปที่…"]') as HTMLElement
        expect(open.textContent).toContain('ค้นหาหรือไปที่…')
        await act(async () => open.click())
        await settle()

        expect(palette()?.getAttribute('aria-label')).toBe('ค้นหาหรือไปที่…')
        expect(combobox().getAttribute('placeholder')).toBe('ค้นหาหน้า โปรเจกต์ Action Rule หรือ Release')
        expect(palette()?.textContent).toContain('โปรเจกต์นี้')
        expect(palette()?.textContent).toContain('ที่อื่น')
        expect(palette()?.textContent).toContain('พร้อม')
        expect(palette()?.textContent).toMatch(/\d+ รายการ/)
    })
})
