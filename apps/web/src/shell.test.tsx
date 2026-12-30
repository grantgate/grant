// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The frame around the pages: what its menu offers, where it stands, and what it leaves alone.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
    createMemoryHistory,
    createRootRoute,
    createRoute,
    createRouter,
    RouterProvider
} from '@tanstack/react-router'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { chooseLocale } from './i18n.ts'
import { setLiveState } from './live-state.ts'
import { NotFound } from './not-found.tsx'
import { OrgGate } from './org-gate.tsx'
import { Frame } from './shell.tsx'
import { followOtherTabs } from './theme.ts'
import { Page } from './ui.tsx'

const server = {
    signedIn: true,
    organizations: ['Acme'],
    working: 'Acme' as string | null,
    permissions: ['token.manage'],
    projectPermissions: [] as string[],
    passkey: true,
    name: 'Alice Moreau',
    signOut: 200,
    signedOut: 0
}

const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function respond(url: string): Response {
    if (url === '/api/v1/meta') return json(200, { auth: { passkey: server.passkey, providers: [] } })

    if (url === '/api/v1/me') {
        return server.signedIn
            ? json(200, {
                  user: { id: 'u-1', email: 'alice@acme.test', name: server.name },
                  organizations: server.organizations.map((name) => ({ id: name, name, slug: name })),
                  workingOrganizationId: server.working,
                  permissions: server.permissions
              })
            : json(401, { code: 'auth.unauthenticated', detail: 'Sign in to continue.' })
    }

    if (url === '/api/v1/projects/web/me') {
        return json(200, { permissions: server.projectPermissions })
    }

    if (url === '/api/auth/sign-out') {
        if (server.signOut !== 200) return json(429, { code: 'rate_limited', detail: 'Too many requests.' })

        server.signedOut += 1
        server.signedIn = false

        return json(200, {})
    }

    return json(404, {})
}

let mounted = 0

/** A page that keeps what was typed for as long as it is not mounted anew. */
function Gated() {
    useState(() => {
        mounted += 1
    })

    return <OrgGate title="Projects">{() => <input aria-label="Draft" />}</OrgGate>
}

const PATHS = [
    '/',
    '/login',
    '/setup',
    '/l/$token',
    '/invitations/$id',
    '/connections',
    '/members',
    '/tokens',
    '/account/passkeys',
    '/projects/$project',
    '/projects/$project/export',
    '/projects/$project/releases',
    '/projects/$project/releases/$releaseId',
    '/projects/$project/runs',
    '/projects/$project/access'
]

let container: HTMLDivElement
let queries: QueryClient
let root: Root

async function settle() {
    for (let round = 0; round < 5; round += 1) {
        await act(() => new Promise((resolve) => setTimeout(resolve, 5)))
    }
}

async function render(path: string) {
    const rootRoute = createRootRoute({ component: Frame, notFoundComponent: NotFound })
    const router = createRouter({
        routeTree: rootRoute.addChildren([
            createRoute({ getParentRoute: () => rootRoute, path: '/projects', component: Gated }),
            ...PATHS.map((each) =>
                createRoute({
                    getParentRoute: () => rootRoute,
                    path: each,
                    component: () => <Page title="A page">{each}</Page>
                })
            )
        ]),
        history: createMemoryHistory({ initialEntries: [path] })
    })

    await act(async () =>
        root.render(
            <QueryClientProvider client={queries}>
                <RouterProvider router={router} />
            </QueryClientProvider>
        )
    )
    await settle()

    return router
}

async function click(element: Element | null | undefined) {
    await act(async () => (element as HTMLElement).click())
    await settle()
}

const one = <T extends Element = HTMLElement>(selector: string) => container.querySelector<T>(selector) as T
const texts = (selector: string) => [...container.querySelectorAll(selector)].map((each) => each.textContent)
const menu = () => texts('.side nav[aria-label="Main"] a')
const crumbs = () => texts('nav[aria-label="Breadcrumb"] li')

const button = (label: string) =>
    [...container.querySelectorAll('button')].find(
        (each) => (each.getAttribute('aria-label') ?? each.textContent) === label
    )
const radio = (value: string) => one<HTMLInputElement>(`.side input[value="${value}"]`)

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('fetch', async (url: string) => respond(url))
    Object.assign(server, { signedIn: true, signOut: 200, signedOut: 0, passkey: true, working: 'Acme' })
    server.name = 'Alice Moreau'
    Object.assign(server, { organizations: ['Acme'], permissions: ['token.manage'], projectPermissions: [] })
    mounted = 0
    queries = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
})

afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    await chooseLocale('en', false)
    delete document.documentElement.dataset.theme
    vi.unstubAllGlobals()
    window.localStorage.clear()
})

describe('the frame', () => {
    it('stands around the page of a member, with one main and named navigation', async () => {
        await render('/connections')

        expect(one('.side .brand').textContent).toBe('Acme, organization')
        expect(one('.side .brand').getAttribute('href')).toBe('/')
        expect(menu()).toEqual(['Overview', 'Projects', 'Connections', 'API tokens', 'Passkeys'])
        expect(texts('.side [aria-current="page"]')).toEqual(['Connections'])
        expect(container.querySelectorAll('main')).toHaveLength(1)
        expect(container.querySelector('nav[aria-label="Project"]')).toBeNull()
        expect(crumbs()).toEqual(['Acme', 'Connections'])
    })

    it('says the frame in Thai when Thai is chosen', async () => {
        await chooseLocale('th')
        await render('/connections')

        expect(texts('.side nav a')).toEqual(['ภาพรวม', 'Projects', 'Connections', 'API tokens', 'Passkeys'])
        expect(texts('.crumbs li')).toEqual(['Acme', 'Connections'])
        expect(one('.side nav').getAttribute('aria-label')).toBe('เมนูหลัก')
        expect(one('.crumbs').getAttribute('aria-label')).toBe('เส้นทางนำทาง')
        expect(one('a').textContent).toBe('ข้ามไปยังเนื้อหา')
        expect(button('ออกจากระบบ')).toBeDefined()
        expect(button('เปิดเมนู')).toBeDefined()
        expect(one('.person').textContent).toContain('ธีม')
    })

    it('offers only what the person may open', async () => {
        Object.assign(server, { permissions: [], passkey: false })
        await render('/connections')

        expect(menu()).toEqual(['Overview', 'Projects', 'Connections'])
    })

    it('offers Members to those who may manage the organization, and names them in the trail', async () => {
        server.permissions = ['org.manage']
        await render('/members')

        expect(menu()).toEqual(['Overview', 'Projects', 'Connections', 'Members', 'Passkeys'])
        expect(crumbs()).toEqual(['Acme', 'Members'])
    })

    it('offers only the account where no organization is chosen', async () => {
        Object.assign(server, { organizations: ['Acme', 'Globex'], working: null })
        await render('/account/passkeys')

        expect(one('.side .brand').textContent).toBe('Choose an organization')
        expect(menu()).toEqual(['Passkeys'])
    })

    it('adds the pages of a project, and says where a release is', async () => {
        queries.setQueryData(['projects', 'Acme'], [{ id: 'p-1', slug: 'web', name: 'Web shop' }])
        await render('/projects/web/releases/rel-1')

        const links = [...container.querySelectorAll('.side nav[aria-label="Project"] a')]
        expect(links.map((each) => [each.textContent, each.getAttribute('href')])).toEqual([
            ['Web shop, all projects', '/projects'],
            ['Releases', '/projects/web/releases'],
            ['Runs', '/projects/web/runs'],
            ['Configuration', '/projects/web'],
            ['Environments', '/projects/web/configure/environments'],
            ['Release types', '/projects/web/configure/release-types'],
            ['Actions', '/projects/web/configure/actions'],
            ['Rules', '/projects/web/configure/rules'],
            ['Channels', '/projects/web/configure/channels'],
            ['Cards', '/projects/web/configure/cards'],
            ['Variables', '/projects/web/configure/variables'],
            ['Export', '/projects/web/export']
        ])
        expect(texts('.side [aria-current="page"]')).toEqual(['Releases'])
        expect(crumbs()).toEqual(['Acme', 'Projects', 'Web shop', 'Releases', 'Release'])
        expect(texts('.crumbs [aria-current="page"]')).toEqual(['Release'])
    })

    it('offers Access where the project role may manage it, and names it in the trail', async () => {
        server.permissions = ['project.create']
        server.projectPermissions = ['project.access.manage']
        await render('/projects/web/access')

        const links = [...container.querySelectorAll('.side nav[aria-label="Project"] a')]
        expect(links.map((each) => [each.textContent, each.getAttribute('href')])).toContainEqual([
            'Access',
            '/projects/web/access'
        ])
        expect(crumbs()).toEqual(['Acme', 'Projects', 'web', 'Access'])
    })

    it('calls one crumb the current page', async () => {
        await render('/projects/web/releases')

        expect(texts('.crumbs [aria-current="page"]')).toEqual(['Releases'])
        expect(texts('.crumbs a')).toEqual(['Acme', 'Projects'])
    })

    it('keeps every crumb its own where names repeat', async () => {
        queries.setQueryData(['projects', 'Acme'], [{ id: 'p-1', slug: 'web', name: 'Releases' }])
        const router = await render('/projects/web/releases/rel-1')

        expect(crumbs()).toEqual(['Acme', 'Projects', 'Releases', 'Releases', 'Release'])
        await act(() => router.navigate({ to: '/connections' }))
        await settle()

        expect(crumbs()).toEqual(['Acme', 'Connections'])
        expect(one('.crumbs li').title).toBe('Acme')
    })

    it('has a name for the way home before it knows the organization', async () => {
        vi.stubGlobal('fetch', () => new Promise(() => {}))
        await render('/connections')

        expect(one('.side .brand').textContent).toBe('Home')
        expect(one('.side .brand').title).toBe('Home')
    })

    it.each(['/nowhere', '/projects/web/nowhere'])('says that %s does not exist', async (path) => {
        await render(path)

        expect(container.querySelectorAll('main')).toHaveLength(1)
        expect(one('h1').textContent).toBe('This address does not exist')
        expect(one('main a').getAttribute('href')).toBe('/')
        expect(texts('.crumbs [aria-current="page"]')).toEqual(['Not found'])
    })

    it.each(['/login', '/setup', '/l/abc.def', '/invitations/i-1'])('leaves %s on its own', async (path) => {
        await render(path)

        expect(container.querySelector('.side, header, .skip')).toBeNull()
        expect(container.querySelector('main')).not.toBeNull()
    })

    it.each([
        ['who is signed out', { signedIn: false }],
        ['in no organization', { organizations: [], working: null }]
    ])('is not drawn around the page of someone %s', async (_case, state) => {
        Object.assign(server, state)
        await render('/connections')

        expect(container.querySelector('.side, header')).toBeNull()
    })

    it('moves to the content by its first link', async () => {
        await render('/connections')

        expect(one('a').textContent).toBe('Skip to content')
        await click(one('.skip'))

        expect(document.activeElement).toBe(one('main'))
    })

    it('opens the sign-in page in another tab when the session ends on a kept page', async () => {
        await render('/projects')
        one<HTMLInputElement>('[aria-label="Draft"]').value = 'kept'

        server.signedIn = false
        await act(() => queries.invalidateQueries({ queryKey: ['me'] }))
        await settle()

        const link = one<HTMLAnchorElement>('[role="alert"] a')
        expect(link.getAttribute('href')).toBe('/login')
        expect(link.getAttribute('target')).toBe('_blank')
        expect(link.getAttribute('rel')).toContain('noopener')
        expect(link.textContent).toBe('sign in again')
        expect(one<HTMLInputElement>('[aria-label="Draft"]').value).toBe('kept')
    })

    it.each(['Globex', null])(
        'opens the Organizations page in another tab after the session changes to %s',
        async (working) => {
            server.organizations = ['Acme', 'Globex']
            await render('/projects')
            one<HTMLInputElement>('[aria-label="Draft"]').value = 'kept'

            server.working = working
            await act(() => queries.invalidateQueries({ queryKey: ['me'] }))
            await settle()

            const link = one<HTMLAnchorElement>('[role="alert"] a')
            expect(link.getAttribute('href')).toBe('/organizations')
            expect(link.getAttribute('target')).toBe('_blank')
            expect(link.getAttribute('rel')).toContain('noopener')
            expect(link.textContent).toBe('the Organizations page')
            expect(one<HTMLInputElement>('[aria-label="Draft"]').value).toBe('kept')
        }
    )

    it.each(['<link>x</link>', 'A & B <b>'])(
        'shows an organization name as text, not markup: %s',
        async (name) => {
            server.organizations = [name, 'Globex']
            server.working = name
            await render('/projects')

            server.working = 'Globex'
            await act(() => queries.invalidateQueries({ queryKey: ['me'] }))
            await settle()

            const alert = one('[role="alert"]')
            expect(alert.textContent).toContain(name)
            expect(alert.querySelectorAll('a')).toHaveLength(1)
            expect(alert.querySelector('b, link')).toBeNull()
        }
    )

    it('keeps the page, and names its organization, when another tab switches', async () => {
        server.organizations = ['Acme', 'Globex']
        await render('/projects')
        one<HTMLInputElement>('[aria-label="Draft"]').value = 'kept'

        server.working = 'Globex'
        await act(() => queries.invalidateQueries({ queryKey: ['me'] }))
        await settle()

        expect(one('.side .brand').textContent).toBe('Globex, organization')
        expect(crumbs()).toEqual(['Acme', 'Projects'])
        expect(one<HTMLInputElement>('[aria-label="Draft"]').value).toBe('kept')
        expect(mounted).toBe(1)
    })
})

describe('a page that is not told of changes', () => {
    afterEach(() => setLiveState('off'))

    const said = () => texts('.top__following')

    it('says so in the header, quietly, and says nothing while all is well', async () => {
        await render('/connections')
        expect(said()).toEqual([])

        await act(async () => setLiveState('down'))
        expect(said()).toEqual(['Not live'])
        expect(one('.top__following').closest('[aria-live], [role="status"], [role="alert"]')).toBeNull()

        await act(async () => setLiveState('offline'))
        expect(said()).toEqual(['Offline'])

        await act(async () => setLiveState('live'))
        expect(said()).toEqual([])
    })

    it('says so in Thai', async () => {
        await chooseLocale('th')
        setLiveState('down')
        await render('/connections')

        expect(said()).toEqual(['ไม่ได้อัปเดตสด'])
    })
})

describe('the person at the foot of the menu', () => {
    it('is named, and signs out to the sign-in page', async () => {
        const router = await render('/connections')

        expect(one('.side .side__foot').textContent).toBe('AMAlice Moreau')
        expect(one('.person fieldset.locale')).not.toBeNull()
        await click(button('Sign out'))

        expect(server.signedOut).toBe(1)
        expect(router.state.location.pathname).toBe('/login')
    })

    it('closes the person menu when its link opens', async () => {
        await render('/connections')
        const panel = one('.person')
        const hide = vi.fn()
        Object.defineProperty(panel, 'hidePopover', { value: hide, configurable: true })

        await click(panel.querySelector('a[href="/organizations"]'))

        expect(hide).toHaveBeenCalled()
    })

    it('takes its initials by letter, not by half of one', async () => {
        server.name = '\u{20BB7}野 \u{1F980} third'
        await render('/connections')

        expect(one('.side .face').textContent).toBe('\u{20BB7}\u{1F980}')
    })

    it('says why signing out failed, and stays', async () => {
        server.signOut = 429
        const router = await render('/connections')
        await click(button('Sign out'))

        expect(one('[role="alert"]').textContent).toContain('Too many requests.')
        expect(router.state.location.pathname).toBe('/connections')
    })

    it('sets the theme at once, and keeps it', async () => {
        await render('/connections')
        expect(radio('system').checked).toBe(true)

        await click(radio('dark'))
        expect(document.documentElement.dataset.theme).toBe('dark')
        expect(window.localStorage.getItem('grant-theme')).toBe('dark')

        await click(radio('system'))
        expect(document.documentElement.dataset.theme).toBeUndefined()
        expect(window.localStorage.getItem('grant-theme')).toBeNull()
    })

    it('takes up the theme chosen in another tab', async () => {
        onTestFinished(followOtherTabs())
        await render('/connections')

        const chosen = (key: string | null, newValue: string | null) =>
            act(async () => {
                window.dispatchEvent(new StorageEvent('storage', { key, newValue }))
            })

        await chosen('grant-theme', 'light')
        expect(document.documentElement.dataset.theme).toBe('light')
        expect(radio('light').checked).toBe(true)

        await chosen('something-else', 'dark')
        expect(radio('light').checked).toBe(true)

        await chosen(null, null)
        expect(radio('system').checked).toBe(true)
    })

    it('sets the theme for this page where storage is blocked', async () => {
        await render('/connections')
        vi.stubGlobal('localStorage', {
            setItem: () => {
                throw new DOMException('blocked', 'SecurityError')
            }
        })

        await click(radio('dark'))

        expect(document.documentElement.dataset.theme).toBe('dark')
        expect(radio('dark').checked).toBe(true)
    })
})

describe('the menu of a phone', () => {
    const sheet = () => one<HTMLDialogElement>('dialog')

    it('opens as a modal dialog with the same pages, and gives the focus back', async () => {
        await render('/connections')
        const open = button('Open menu') as HTMLButtonElement
        const modal = vi.spyOn(sheet(), 'showModal')

        await click(open)
        expect(modal).toHaveBeenCalled()
        expect(sheet().open).toBe(true)
        expect(open.getAttribute('aria-expanded')).toBe('true')
        expect(sheet().querySelector('nav[aria-label="Main"]')).not.toBeNull()

        await click(button('Close menu'))
        expect(sheet().open).toBe(false)
        expect(document.activeElement).toBe(open)
    })

    it.each(['/tokens', '/connections'])('closes on the way to %s', async (to) => {
        const router = await render('/connections')
        await click(button('Open menu'))

        await click(sheet().querySelector(`a[href="${to}"]`))

        expect(router.state.location.pathname).toBe(to)
        expect(sheet().open).toBe(false)
        expect(document.activeElement).toBe(button('Open menu'))
    })
})
