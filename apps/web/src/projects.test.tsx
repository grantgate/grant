// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The Projects and project configuration pages, rendered with the real router and queries against a
// scripted server that keeps the API's ETag and approval rules (09 D-09.26, 12 §17).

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
import { OrgGate } from './org-gate.tsx'
import { ProjectConfig } from './pages/project-config.tsx'
import { Projects } from './pages/projects.tsx'

type Problem = { status: number; body: Record<string, unknown> }

interface OpenRevision {
    id: string
    status: 'draft' | 'pending_approval'
    draftVersion: number
    document: unknown
    editors: string[]
    rejection: { reason: string; by: string; at: string } | null
    changeSummary: null | { added: number; removed: number; changed: number; touchesProtected: boolean }
    baseRevisionId: string | null
}

const server = {
    userId: 'u-owner',
    permissions: [] as string[],
    projects: [{ id: 'p-1', slug: 'web', name: 'Web' }],
    published: null as null | { revisionId: string; number: number; publishedAt: string; document: unknown },
    draft: null as OpenRevision | null,
    check: { valid: true, errors: [], warnings: [] } as Record<string, unknown>,
    /** What publishing answers next: published, sent for approval, or a problem. */
    publish: 'published' as 'published' | 'pending' | Problem,
    /** A proxy that drops the ETag header. */
    stripEtag: false,
    /** A proxy that weakens the ETag (`W/`), as compression can. */
    weakEtag: false,
    /** What approving answers next. */
    approve: 'published' as 'published' | 'pending' | Problem,
    /** What creating a project answers, when not created. */
    createProblem: null as Problem | null,
    projectsStatus: 200,
    /** The project was renamed away: its old URL answers not found. */
    gone: false,
    /** Another slug the project answers to, as after a publish renamed it. */
    renamedTo: null as string | null,
    /** Holds a check of the document, answered when released. */
    holdCheck: null as Promise<void> | null,
    /** What the next change (not a read) answers instead, once. */
    once: null as Problem | null,
    /** Whether the signed-in person belongs to any organization. */
    inOrganization: true,
    /** Holds a GET of the draft, answered as the server had it when asked, until released. */
    holdDraftGet: null as Promise<void> | null,
    requests: [] as Array<{ method: string; url: string; body: unknown; ifMatch: string | null }>
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    const { etag, ...rest } = headers

    return new Response(JSON.stringify(body), {
        status,
        headers: {
            'content-type': 'application/json',
            ...rest,
            ...(etag && !server.stripEtag && { etag: server.weakEtag ? `W/${etag}` : etag })
        }
    })
}

const etagOf = (draft: OpenRevision) => `"${draft.id}.${draft.draftVersion}"`

function respond(given: string, init: RequestInit = {}): Response | Promise<Response> {
    // The project's id names it as its slug does, in any case, and so does the slug a publish gave it.
    const url = given.replace(
        new RegExp(`/api/v1/projects/(p-1|${server.renamedTo ?? 'p-1'})/`, 'i'),
        '/api/v1/projects/web/'
    )
    const method = init.method ?? 'GET'
    const headers = new Headers(init.headers)
    const body = init.body === undefined ? undefined : JSON.parse(String(init.body))
    const ifMatch = headers.get('if-match')
    const config = '/api/v1/projects/web/config'
    const draft = server.draft

    server.requests.push({ method, url, body, ifMatch })

    if (server.gone && url.startsWith('/api/v1/projects/web/')) {
        return json(404, {
            code: 'not_found',
            title: 'Project not found',
            detail: 'There is no project web in this organization.'
        })
    }

    if (server.once && method !== 'GET' && url.startsWith(config)) {
        const { status, body: problem } = server.once

        server.once = null
        return json(status, problem)
    }

    if (url === `${config}/validate` && server.holdCheck) {
        const held = server.holdCheck
        const answer = json(200, server.check)

        server.holdCheck = null
        return held.then(() => answer)
    }

    if (url === `${config}/draft` && method === 'GET' && server.holdDraftGet) {
        const held = server.holdDraftGet
        // Answered as things stood when it was asked, however late it arrives.
        const answer = draft
            ? json(200, draft, { etag: etagOf(draft) })
            : json(404, { code: 'config.no_draft', detail: 'No draft.' })

        server.holdDraftGet = null
        return held.then(() => answer)
    }

    const stale = () =>
        draft?.status === 'pending_approval'
            ? json(409, { code: 'config.pending_approval', detail: 'The revision is waiting for approval.' })
            : draft && ifMatch !== etagOf(draft)
              ? json(412, { code: 'config.draft_conflict', detail: 'The draft changed: load it again.' })
              : null

    if (url === '/api/v1/meta') {
        return json(200, { version: 't', edition: 'node', setupRequired: false, configSchemaVersion: 1 })
    }

    if (url === '/api/v1/me') {
        return json(200, {
            user: { id: server.userId, email: 'a@acme.test' },
            organizations: server.inOrganization ? [{ id: 'o-1', name: 'Acme', slug: 'acme' }] : [],
            activeOrganizationId: server.inOrganization ? 'o-1' : null,
            workingOrganizationId: server.inOrganization ? 'o-1' : null,
            permissions: server.permissions
        })
    }

    if (url.startsWith('/api/v1/projects?')) {
        return server.projectsStatus === 200
            ? json(200, { items: server.projects, nextCursor: null })
            : json(server.projectsStatus, { code: 'internal', detail: 'The project list could not be read.' })
    }

    if (url === '/api/v1/projects' && method === 'POST' && server.createProblem) {
        return json(server.createProblem.status, server.createProblem.body)
    }

    if (url === '/api/v1/projects' && method === 'POST') {
        const created = { id: `p-${server.projects.length + 1}`, ...(body as { slug: string; name: string }) }

        server.projects.push(created)
        return json(201, created)
    }

    if (url === config) {
        return server.published
            ? json(200, { publishedBy: 'u-owner', ...server.published })
            : json(404, { code: 'project.not_published', detail: 'Nothing is published.' })
    }

    if (url === `${config}/draft` && method === 'GET') {
        return draft
            ? json(200, draft, { etag: etagOf(draft) })
            : json(404, { code: 'config.no_draft', detail: 'No draft.' })
    }

    if (url === `${config}/draft` && method === 'PUT') {
        const { document, baseRevisionId } = body as { document: unknown; baseRevisionId?: string | null }

        if (!draft) {
            server.draft = {
                id: 'r-1',
                status: 'draft',
                draftVersion: 1,
                document,
                editors: [server.userId],
                rejection: null,
                changeSummary: null,
                baseRevisionId: baseRevisionId ?? null
            }
        } else {
            const refused = stale()

            if (refused) {
                return refused
            }

            server.draft = { ...draft, document, draftVersion: draft.draftVersion + 1 }
        }

        return json(200, server.draft, { etag: etagOf(server.draft as OpenRevision) })
    }

    if (url === `${config}/draft` && method === 'DELETE') {
        server.draft = null
        return new Response(null, { status: 204 })
    }

    if (url === `${config}/validate`) {
        return json(200, server.check)
    }

    if ((url === `${config}/publish` || (url === `${config}/draft` && method === 'DELETE')) && !draft) {
        return json(404, {
            code: 'config.no_draft',
            detail: 'Project web has no draft configuration.',
            hint: 'Write one with PUT …/config/draft.'
        })
    }

    if (url === `${config}/publish`) {
        const refused = stale()

        if (refused) {
            return refused
        }

        if (typeof server.publish === 'object') {
            return json(server.publish.status, server.publish.body)
        }

        if (server.publish === 'pending') {
            server.draft = { ...(draft as OpenRevision), status: 'pending_approval' }
            return json(202, {
                status: 'pending_approval',
                revisionId: 'r-1',
                detail: 'Someone else approves it.'
            })
        }

        server.published = {
            revisionId: 'r-1',
            number: 1,
            publishedAt: '2026-12-10T10:00:00.000Z',
            document: draft?.document
        }
        server.draft = null
        return json(200, { status: 'published', revisionId: 'r-1', number: 1 })
    }

    if (url === `${config}/revisions/r-1/approve` && typeof server.approve === 'object') {
        return json(server.approve.status, server.approve.body)
    }

    if (url === `${config}/revisions/r-1/approve` && server.approve === 'pending') {
        return json(202, {
            status: 'pending_approval',
            revisionId: 'r-1',
            detail: 'A second approval is needed.'
        })
    }

    if (url === `${config}/revisions/r-1/approve`) {
        server.published = {
            revisionId: 'r-1',
            number: 1,
            publishedAt: '2026-12-10T10:00:00.000Z',
            document: draft?.document
        }
        server.draft = null
        return json(200, { status: 'published', revisionId: 'r-1', number: 1 })
    }

    if (url === `${config}/revisions/r-1/reject`) {
        const { reason } = body as { reason?: string }

        server.draft = {
            ...(draft as OpenRevision),
            status: 'draft',
            draftVersion: (draft as OpenRevision).draftVersion + 1,
            rejection: reason ? { reason, by: server.userId, at: '2026-12-10T10:00:00.000Z' } : null
        }
        return json(200, { status: 'draft', withdrawn: reason === undefined })
    }

    if (url.startsWith('/api/v1/projects/typo/')) {
        return json(404, { code: 'not_found', detail: 'There is no project typo in this organization.' })
    }

    return json(404, {})
}

let container: HTMLDivElement
let root: Root
let queries: QueryClient

async function render(path: string) {
    const rootRoute = createRootRoute()
    const router = createRouter({
        routeTree: rootRoute.addChildren([
            createRoute({ getParentRoute: () => rootRoute, path: '/', component: () => 'home' }),
            createRoute({ getParentRoute: () => rootRoute, path: '/login', component: () => 'login' }),
            createRoute({ getParentRoute: () => rootRoute, path: '/projects', component: Projects }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/gate',
                component: () => (
                    <OrgGate title="Gate" permission="project.publish">
                        {() => 'inside'}
                    </OrgGate>
                )
            }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/projects/$project',
                component: ProjectConfig
            })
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
    await settle()

    return router
}

async function settle() {
    for (let round = 0; round < 10; round += 1) {
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 5))
        })
    }
}

const button = (label: string) =>
    [...container.querySelectorAll('button')].find((element) => element.textContent === label) as
        | HTMLButtonElement
        | undefined

async function press(label: string) {
    const target = button(label)

    if (!target) {
        throw new Error(`No button "${label}" in: ${container.textContent}`)
    }

    await act(async () => target.click())
    await settle()
}

/** Types into a field as a person would, so React sees the change. */
async function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
    await act(async () => {
        const prototype =
            field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype

        Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(field, value)
        field.dispatchEvent(new Event('input', { bubbles: true }))
    })
}

const editor = () =>
    container.querySelector('textarea[aria-label="Configuration document"]') as HTMLTextAreaElement
const sent = (method: string, suffix: string) =>
    server.requests.filter((request) => request.method === method && request.url.endsWith(suffix))

beforeEach(() => {
    Object.assign(server, {
        userId: 'u-owner',
        permissions: ['project.create', 'project.configure', 'project.publish'],
        projects: [{ id: 'p-1', slug: 'web', name: 'Web' }],
        published: null,
        draft: null,
        check: { valid: true, errors: [], warnings: [] },
        publish: 'published',
        stripEtag: false,
        weakEtag: false,
        approve: 'published',
        createProblem: null,
        projectsStatus: 200,
        gone: false,
        renamedTo: null,
        holdCheck: null,
        once: null,
        inOrganization: true,
        holdDraftGet: null,
        requests: []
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

afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
})

describe('Projects', () => {
    it('lists the projects, and creates one that opens on its configuration', async () => {
        const router = await render('/projects')

        expect(container.querySelector('a[href="/projects/web"]')?.textContent).toBe('Web')

        const [name, slug] = [...container.querySelectorAll('input')] as HTMLInputElement[]
        await type(name as HTMLInputElement, 'Shop')
        await type(slug as HTMLInputElement, 'shop')
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()

        expect(sent('POST', '/api/v1/projects')[0]?.body).toEqual({ slug: 'shop', name: 'Shop' })
        expect(router.state.location.pathname).toBe('/projects/shop')
    })

    it('tells someone who cannot create projects so, with no form', async () => {
        server.permissions = []
        await render('/projects')

        expect(container.querySelector('form')).toBeNull()
        expect(container.textContent).toContain('cannot create projects')
    })
})

describe('a project configuration', () => {
    it('starts a first draft on nothing published, from a document that announces releases', async () => {
        await render('/projects/web')

        expect(container.textContent).toContain('Nothing is published yet')
        await press('Start a draft')

        expect(sent('PUT', '/config/draft')[0]?.body).toEqual({
            baseRevisionId: null,
            document: {
                schemaVersion: 1,
                project: { slug: 'web', name: 'Web' },
                environments: [{ id: 'production', name: 'Production' }],
                releaseTypes: [
                    {
                        id: 'release',
                        name: 'Release',
                        detection: { sources: [{ kind: 'api' }] },
                        matching: { tagPattern: { value: 'v*' } }
                    }
                ]
            }
        })
        expect(JSON.parse(editor().value)).toMatchObject({ project: { slug: 'web' } })
    })

    it('edits the published document in a draft opened on that revision', async () => {
        server.published = {
            revisionId: 'r-0',
            number: 3,
            publishedAt: '2026-12-09T10:00:00.000Z',
            document: { v: 3 }
        }
        await render('/projects/web')

        expect(container.textContent).toContain('Published revision 3')
        await press('Edit in a draft')

        expect(sent('PUT', '/config/draft')[0]?.body).toEqual({ baseRevisionId: 'r-0', document: { v: 3 } })
    })

    it('saves over the ETag it read, and says where the text stops being JSON', async () => {
        server.draft = {
            id: 'r-1',
            status: 'draft',
            draftVersion: 2,
            document: { v: 1 },
            editors: ['u-owner'],
            rejection: { reason: 'Rename it', by: 'u-admin', at: '2026-12-10T09:00:00.000Z' },
            changeSummary: null,
            baseRevisionId: null
        }
        await render('/projects/web')

        expect(container.querySelector('[role="note"]')?.textContent).toContain('Rename it')
        expect(button('Save')?.disabled).toBe(true)

        await type(editor(), '{"v": ')
        expect(button('Publish')?.disabled).toBe(true)
        await press('Save')
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('The document is not JSON')
        expect(sent('PUT', '/config/draft')).toEqual([])

        await type(editor(), '{"v": 2}')
        await press('Save')
        expect(sent('PUT', '/config/draft')[0]).toMatchObject({
            ifMatch: '"r-1.2"',
            body: { document: { v: 2 } }
        })
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Saved.')
        expect(button('Publish')?.disabled).toBe(false)
    })

    it('offers to load the latest draft when someone saved first', async () => {
        server.draft = {
            id: 'r-1',
            status: 'draft',
            draftVersion: 1,
            document: { v: 1 },
            editors: ['u-owner'],
            rejection: null,
            changeSummary: null,
            baseRevisionId: null
        }
        await render('/projects/web')
        // Someone else saves meanwhile.
        server.draft = { ...server.draft, draftVersion: 2, document: { v: 'theirs' } }

        await type(editor(), '{"v": "mine"}')
        await press('Save')
        expect(container.querySelector('[role="alert"]')?.textContent).toContain(
            'Someone else changed the draft since you loaded it'
        )

        await press('Load the latest configuration')
        expect(JSON.parse(editor().value)).toEqual({ v: 'theirs' })
        expect(
            (container.querySelector('textarea[aria-label="Your edits, not saved"]') as HTMLTextAreaElement)
                .value
        ).toBe('{"v": "mine"}')
    })

    it('shows what the checks found, and publishes once its warnings are acknowledged', async () => {
        server.draft = {
            id: 'r-1',
            status: 'draft',
            draftVersion: 1,
            document: { v: 1 },
            editors: ['u-owner'],
            rejection: null,
            changeSummary: null,
            baseRevisionId: null
        }
        server.check = {
            valid: false,
            errors: [
                {
                    code: 'TPL-110',
                    severity: 'error',
                    path: 'rules[hotfix].reason',
                    message: '`actor` is not available here'
                }
            ],
            warnings: []
        }
        await render('/projects/web')

        await press('Check')
        expect(container.textContent).toContain('rules[hotfix].reason')
        expect(container.textContent).toContain('(TPL-110)')

        const warning = {
            code: 'CFG-711',
            severity: 'warning',
            path: 'project.defaultChannel',
            message: 'No channel gets cards'
        }
        server.publish = {
            status: 422,
            body: {
                code: 'config.unacknowledged_warnings',
                detail: 'Read the warnings first.',
                warnings: [warning]
            }
        }
        await press('Publish')
        expect(container.textContent).toContain('No channel gets cards')
        expect(sent('POST', '/config/publish')[0]).toMatchObject({
            ifMatch: '"r-1.1"',
            body: { acknowledgeWarnings: false }
        })

        server.publish = 'published'
        await act(async () => (container.querySelector('input[type="checkbox"]') as HTMLInputElement).click())
        await press('Publish')
        expect(sent('POST', '/config/publish')[1]?.body).toEqual({ acknowledgeWarnings: true })
        expect(container.textContent).toContain('Published as revision 1.')
        expect(container.textContent).toContain('Published revision 1')
    })

    it('sends a protected change for approval, which its author may withdraw', async () => {
        server.draft = {
            id: 'r-1',
            status: 'draft',
            draftVersion: 1,
            document: { v: 1 },
            editors: ['u-owner'],
            rejection: null,
            changeSummary: null,
            baseRevisionId: null
        }
        server.publish = 'pending'
        await render('/projects/web')

        await press('Publish')
        expect(container.textContent).toContain('Sent for approval.')
        expect(container.textContent).toContain('Waiting for approval')
        expect(button('Approve and publish')).toBeUndefined()

        await press('Withdraw to edit it')
        expect(sent('POST', '/revisions/r-1/reject')[0]).toMatchObject({ ifMatch: '"r-1.1"', body: {} })
        expect(editor()).not.toBeNull()
    })

    it('lets someone else send it back with what to change', async () => {
        const pending: OpenRevision = {
            id: 'r-1',
            status: 'pending_approval',
            draftVersion: 4,
            document: { v: 1 },
            editors: ['u-author'],
            rejection: null,
            changeSummary: { added: 1, removed: 0, changed: 0, touchesProtected: true },
            baseRevisionId: null
        }
        server.draft = pending
        await render('/projects/web')

        expect(container.textContent).toContain('1 added, 0 removed, 0 changed')
        expect(button('Send back')?.disabled).toBe(true)
        await type(container.querySelector('textarea') as HTMLTextAreaElement, 'Needs two approvals')
        await press('Send back')
        expect(sent('POST', '/revisions/r-1/reject')[0]).toMatchObject({
            ifMatch: '"r-1.4"',
            body: { reason: 'Needs two approvals' }
        })
    })

    it('lets someone else approve it, once they have read its warnings', async () => {
        server.draft = {
            id: 'r-1',
            status: 'pending_approval',
            draftVersion: 4,
            document: { v: 1 },
            editors: ['u-author'],
            rejection: null,
            changeSummary: { added: 1, removed: 0, changed: 0, touchesProtected: true },
            baseRevisionId: null
        }
        server.check = {
            valid: true,
            errors: [],
            warnings: [
                {
                    code: 'CFG-711',
                    severity: 'warning',
                    path: 'project.defaultChannel',
                    message: 'No channel gets cards'
                }
            ]
        }
        await render('/projects/web')

        // The approver reads what the checks find in this very version before approving it.
        expect(sent('POST', '/config/validate')[0]?.body).toEqual({ document: { v: 1 } })
        expect(container.textContent).toContain('No channel gets cards')
        expect(button('Approve and publish')?.disabled).toBe(true)
        await act(async () => (container.querySelector('input[type="checkbox"]') as HTMLInputElement).click())
        await press('Approve and publish')
        expect(sent('POST', '/revisions/r-1/approve')[0]).toMatchObject({
            ifMatch: '"r-1.4"',
            body: { acknowledgeWarnings: true }
        })
        expect(container.textContent).toContain('Published as revision 1.')
    })

    it('asks before discarding everyone’s edits', async () => {
        server.draft = {
            id: 'r-1',
            status: 'draft',
            draftVersion: 1,
            document: { v: 1 },
            editors: ['u-owner'],
            rejection: null,
            changeSummary: null,
            baseRevisionId: null
        }
        const answers = [false, true]
        Object.defineProperty(window, 'confirm', {
            value: () => answers.shift(),
            configurable: true,
            writable: true
        })
        onTestFinished(() => {
            Reflect.deleteProperty(window, 'confirm')
        })
        await render('/projects/web')

        server.once = { status: 409, body: { code: 'config.rebase_required', detail: 'Rebase.' } }
        await press('Publish')
        const said = container.querySelector('[role="alert"]')?.textContent

        // Cancelling changes nothing, not even what the page was saying.
        await press('Discard')
        expect(sent('DELETE', '/config/draft')).toEqual([])
        expect(container.querySelector('[role="alert"]')?.textContent).toBe(said)
        expect(said).toContain('discard this draft')
        await press('Discard')
        expect(sent('DELETE', '/config/draft')[0]?.ifMatch).toBe('"r-1.1"')
        expect(button('Start a draft')).toBeDefined()
    })

    it('shows a member what is published, and nothing to change', async () => {
        server.permissions = []
        server.published = {
            revisionId: 'r-0',
            number: 2,
            publishedAt: '2026-12-09T10:00:00.000Z',
            document: { v: 2 }
        }
        await render('/projects/web')

        expect(container.textContent).toContain('can read the configuration, not change it')
        expect(container.querySelector('pre')?.textContent).toContain('"v": 2')
        expect(sent('GET', '/config/draft')).toEqual([])
        expect(container.querySelectorAll('button')).toHaveLength(0)
    })
})

describe('a project configuration, kept honest', () => {
    const draftAt = (draftVersion: number, document: unknown = { v: draftVersion }): OpenRevision => ({
        id: 'r-1',
        status: 'draft',
        draftVersion,
        document,
        editors: ['u-owner'],
        rejection: null,
        changeSummary: null,
        baseRevisionId: null
    })

    it('saves over the version it showed, even when a newer one arrives while editing', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": "mine"}')

        // Someone else saves, and the page refetches in the background (window focus, say).
        server.draft = draftAt(2, { v: 'theirs' })
        await act(async () => queries.invalidateQueries({ queryKey: ['draft', 'web'] }))
        await settle()
        expect(JSON.parse(editor().value)).toEqual({ v: 'mine' })
        expect(container.textContent).toContain('Someone saved a newer version of the draft')

        await press('Save')
        expect(sent('PUT', '/config/draft')[0]?.ifMatch).toBe('"r-1.1"')
        expect(server.draft?.document).toEqual({ v: 'theirs' })
    })

    it('shows the saved text at once, without a stale moment', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        const reads = sent('GET', '/config/draft').length

        await type(editor(), '{"v": 2}')
        await press('Save')
        expect(JSON.parse(editor().value)).toEqual({ v: 2 })
        expect(sent('GET', '/config/draft')).toHaveLength(reads)
    })

    it('forgets an acknowledgement once the document changes', async () => {
        server.draft = draftAt(1)
        server.check = {
            valid: true,
            errors: [],
            warnings: [
                {
                    code: 'CFG-711',
                    severity: 'warning',
                    path: 'project.defaultChannel',
                    message: 'No channel'
                }
            ]
        }
        await render('/projects/web')
        await press('Check')
        await act(async () => (container.querySelector('input[type="checkbox"]') as HTMLInputElement).click())

        await type(editor(), '{"v": 2}')
        await press('Save')
        await press('Publish')
        expect(sent('POST', '/config/publish')[0]?.body).toEqual({ acknowledgeWarnings: false })
    })

    it('follows the project to its new slug when publishing renames it', async () => {
        server.draft = draftAt(1, { project: { slug: 'shop', name: 'Shop' } })
        server.renamedTo = 'shop'
        const router = await render('/projects/web')

        await press('Publish')
        expect(router.state.location.pathname).toBe('/projects/shop')
        expect(container.textContent).toContain('Published as revision 1.')
        // Shown once: the old URL is replaced, and a reload of the new one does not carry the notice again.
        expect(router.history.length).toBe(1)
        expect(router.state.location.state.notice).toBeUndefined()
    })

    it('names a first draft after the project, even from a URL with its id', async () => {
        await render('/projects/p-1')

        await press('Start a draft')
        expect(sent('PUT', '/config/draft')[0]?.body).toMatchObject({
            document: { project: { slug: 'web', name: 'Web' } }
        })
    })

    it('offers nothing to start when the project cannot be read', async () => {
        await render('/projects/typo')

        expect(container.querySelector('[role="alert"]')?.textContent).toContain('There is no project typo')
        expect(container.textContent).not.toContain('Nothing is published yet')
        expect(button('Start a draft')).toBeUndefined()
    })

    it('offers the latest when the draft went for approval meanwhile', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": 2}')
        server.draft = { ...draftAt(1), status: 'pending_approval', editors: ['u-author'] }

        await press('Save')
        expect(container.querySelector('[role="alert"]')?.textContent).toContain(
            'The draft was sent for approval meanwhile'
        )
        await press('Load the latest configuration')
        expect(container.textContent).toContain('Waiting for approval')
    })

    it('says who approves a change that does not touch a protected environment', async () => {
        server.draft = {
            ...draftAt(1),
            status: 'pending_approval',
            editors: ['u-author'],
            changeSummary: { added: 0, removed: 0, changed: 1, touchesProtected: false }
        }
        await render('/projects/web')

        expect(container.textContent).toContain(
            'Someone else who can publish approves it (0 added, 0 removed, 1 changed).'
        )
        expect(container.textContent).not.toContain('protected')
    })

    it('says what to do when the text is no document, or the ETag never arrives', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')

        await type(editor(), '[]')
        await press('Save')
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('must be a JSON object')

        server.stripEtag = true
        await type(editor(), '{"v": 2}')
        await press('Save')
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('without an ETag')
    })
})

describe('a project configuration, when others act first', () => {
    const draftAt = (draftVersion: number, document: unknown = { v: draftVersion }): OpenRevision => ({
        id: 'r-1',
        status: 'draft',
        draftVersion,
        document,
        editors: ['u-owner'],
        rejection: null,
        changeSummary: null,
        baseRevisionId: null
    })
    const alert = () => container.querySelector('[role="alert"]')?.textContent ?? ''
    const refetchDraft = async () => {
        await act(async () => {
            void queries.invalidateQueries({ queryKey: ['draft', 'web'] })
        })
        await settle()
    }

    it('shows the approval view when someone submits the draft, at the same version', async () => {
        server.draft = draftAt(3)
        await render('/projects/web')

        server.draft = { ...draftAt(3), status: 'pending_approval', editors: ['u-author'] }
        await refetchDraft()
        expect(container.textContent).toContain('Waiting for approval')
        expect(editor()).toBeNull()
    })

    it('says the draft is gone when someone published it, and loads what is published', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        server.draft = null

        await press('Publish')
        expect(alert()).toContain('published or discarded by someone else')
        expect(alert()).not.toContain('PUT')
        await press('Load the latest configuration')
        expect(button('Start a draft')).toBeDefined()
    })

    it('says so when the draft goes away while editing', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": "mine"}')

        server.draft = null
        await refetchDraft()
        expect(container.textContent).toContain('The draft was published or discarded meanwhile')
    })

    it('keeps the saved text when an older fetch lands after the save', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        await type(editor(), '{"v": 2}')

        let release = () => {}
        server.holdDraftGet = new Promise((resolve) => {
            release = resolve
        })
        await act(async () => {
            void queries.invalidateQueries({ queryKey: ['draft', 'web'] })
        })
        await press('Save')
        await act(async () => release())
        await settle()

        expect(JSON.parse(editor().value)).toEqual({ v: 2 })
    })

    it('sends a renamed project back to the list instead of reloading it forever', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        server.gone = true

        await type(editor(), '{"v": 2}')
        await press('Save')
        expect(alert()).toContain('There is no project web')
        expect(button('Load the latest configuration')).toBeUndefined()
        expect(container.textContent).toContain('It may have been renamed by a publish')
    })

    it('says why a first draft cannot be started', async () => {
        server.projectsStatus = 500
        await render('/projects/web')
        expect(alert()).toContain('The project list could not be read')
    })

    it('says so when the project is not in the list', async () => {
        server.projects = []
        await render('/projects/web')
        expect(container.textContent).toContain("not in the organization's list")
    })

    it('matches a project id in any case', async () => {
        await render('/projects/P-1')
        await press('Start a draft')
        expect(sent('PUT', '/config/draft')[0]?.body).toMatchObject({
            document: { project: { slug: 'web' } }
        })
    })

    it('shows the findings of a refused approval, and an approval that still waits', async () => {
        server.draft = {
            ...draftAt(4),
            status: 'pending_approval',
            editors: ['u-author'],
            changeSummary: { added: 1, removed: 0, changed: 0, touchesProtected: true }
        }
        server.approve = {
            status: 422,
            body: {
                code: 'config.unacknowledged_warnings',
                detail: 'The configuration has warnings.',
                hint: 'Read them, then send acknowledgeWarnings: true.',
                warnings: [
                    { code: 'CFG-704', severity: 'warning', path: 'environments[qa]', message: 'Not used' }
                ]
            }
        }
        await render('/projects/web')

        await press('Approve and publish')
        expect(container.textContent).toContain('environments[qa]')
        // Said for someone at the dashboard, not to an API client.
        expect(alert()).toContain('tick the box')
        expect(alert()).not.toContain('acknowledgeWarnings')
        expect(container.querySelector('input[type="checkbox"]')).not.toBeNull()

        server.approve = 'pending'
        await act(async () => (container.querySelector('input[type="checkbox"]') as HTMLInputElement).click())
        await press('Approve and publish')
        expect(container.textContent).toContain('A second approval is needed.')
    })

    it('lists the errors of a refused publish', async () => {
        server.draft = draftAt(1)
        server.publish = {
            status: 422,
            body: {
                code: 'config.invalid',
                detail: '1 error must be fixed before it can be published.',
                errors: [
                    {
                        code: 'CFG-204',
                        severity: 'error',
                        path: 'actions[ship].availability',
                        message: 'Unknown release type'
                    }
                ],
                warnings: []
            }
        }
        await render('/projects/web')

        await press('Publish')
        expect(container.textContent).toContain('actions[ship].availability')
        expect(container.textContent).not.toContain('No errors.')
    })

    it('refuses an ETag a proxy weakened, and says to check the proxy', async () => {
        server.draft = draftAt(1)
        server.weakEtag = true
        await render('/projects/web')

        expect(container.querySelector('[role="alert"]')?.textContent).toContain('weak')
        // The draft could not be read, not found missing: starting another would fail or clash with it.
        expect(button('Start a draft')).toBeUndefined()
        expect(button('Edit in a draft')).toBeUndefined()
    })

    it('says why a project was not created', async () => {
        server.createProblem = {
            status: 409,
            body: {
                code: 'project.slug_taken',
                detail: 'This organization already has a project web. Choose another slug.'
            }
        }
        await render('/projects')
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()

        expect(alert()).toContain('already has a project web')
    })

    it('shows no findings made for text the editor has moved on from', async () => {
        server.draft = draftAt(1)
        server.check = {
            valid: true,
            errors: [],
            warnings: [
                { code: 'CFG-704', severity: 'warning', path: 'environments[qa]', message: 'Not used' }
            ]
        }
        await render('/projects/web')

        let release = () => {}
        server.holdCheck = new Promise((resolve) => {
            release = resolve
        })
        await act(async () => button('Check')?.click())
        await type(editor(), '{"v": 2}')
        await act(async () => release())
        await settle()
        expect(container.textContent).not.toContain('environments[qa]')
    })

    it('shows no findings made for an older version of the same text', async () => {
        server.draft = draftAt(1)
        server.check = {
            valid: true,
            errors: [],
            warnings: [
                { code: 'CFG-704', severity: 'warning', path: 'environments[qa]', message: 'Not used' }
            ]
        }
        await render('/projects/web')

        // The same text in a newer version of the draft: the version, not only the text, was checked.
        await press('Check')
        expect(container.textContent).toContain('environments[qa]')
        server.draft = draftAt(2, { v: 1 })
        await refetchDraft()
        expect(container.textContent).not.toContain('environments[qa]')
    })

    it('does not carry an acknowledgement over to a newer version of the draft', async () => {
        server.draft = draftAt(1)
        server.check = {
            valid: true,
            errors: [],
            warnings: [
                { code: 'CFG-704', severity: 'warning', path: 'environments[qa]', message: 'Not used' }
            ]
        }
        await render('/projects/web')
        await press('Check')
        await act(async () => (container.querySelector('input[type="checkbox"]') as HTMLInputElement).click())

        // Someone saves a version with other warnings; the editor, holding no edits, shows it.
        server.draft = draftAt(2)
        await refetchDraft()
        await press('Publish')
        expect(sent('POST', '/config/publish')[0]?.body).toEqual({ acknowledgeWarnings: false })
    })

    it('keeps every set of edits set aside, until each is dismissed', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')
        const keptAside = () =>
            [...container.querySelectorAll('textarea[aria-label="Your edits, not saved"]')].map(
                (field) => (field as HTMLTextAreaElement).value
            )

        for (const [version, edits] of [
            [2, '{"v": "first"}'],
            [3, '{"v": "second"}']
        ] as const) {
            server.draft = draftAt(version, { v: 'theirs' })
            await type(editor(), edits)
            await press('Save')
            await press('Load the latest configuration')
        }
        expect(keptAside()).toEqual(['{"v": "first"}', '{"v": "second"}'])

        await press('Dismiss')
        expect(keptAside()).toEqual(['{"v": "second"}'])
    })

    it('offers the latest when a revision is not found but the project is', async () => {
        server.draft = draftAt(1)
        server.once = { status: 404, body: { code: 'not_found', detail: 'There is no revision r-1.' } }
        await render('/projects/web')

        await type(editor(), '{"v": 2}')
        await press('Save')
        expect(button('Load the latest configuration')).toBeDefined()
        expect(container.textContent).not.toContain('It may have been renamed by a publish')
    })

    it('does not offer to load again what a rebase needs, but says what to do', async () => {
        server.draft = draftAt(1)
        server.once = {
            status: 409,
            body: { code: 'config.rebase_required', detail: 'Send baseRevisionId again.' }
        }
        await render('/projects/web')

        await press('Publish')
        expect(alert()).toContain('start a new one from what is published')
        expect(alert()).not.toContain('baseRevisionId')
        expect(button('Load the latest configuration')).toBeUndefined()
    })

    it('tells a member who created a project who configures it, and stays on the list', async () => {
        server.permissions = ['project.create']
        const router = await render('/projects')

        const [name, slug] = [...container.querySelectorAll('input')] as HTMLInputElement[]
        await type(name as HTMLInputElement, 'Shop')
        await type(slug as HTMLInputElement, 'shop')
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()

        expect(router.state.location.pathname).toBe('/projects')
        expect(container.textContent).toContain(
            'Created Shop. An owner or admin of the organization configures it before it takes releases.'
        )
        expect(container.querySelector('a[href="/projects/shop"]')?.textContent).toBe('Shop')
    })

    it('starts again from what someone published meanwhile', async () => {
        await render('/projects/web')

        server.published = {
            revisionId: 'r-9',
            number: 1,
            publishedAt: '2026-12-10T10:00:00.000Z',
            document: { v: 'theirs' }
        }
        server.once = { status: 409, body: { code: 'config.rebase_required', detail: 'Rebase.' } }
        await press('Start a draft')
        expect(alert()).toContain('Someone published a configuration meanwhile')
        expect(alert()).not.toContain('discard this draft')

        await press('Edit in a draft')
        expect(sent('PUT', '/config/draft')[1]?.body).toEqual({
            document: { v: 'theirs' },
            baseRevisionId: 'r-9'
        })
    })

    it('keeps the edits set aside when a publish renames the project', async () => {
        server.draft = draftAt(1)
        server.renamedTo = 'shop'
        const router = await render('/projects/web')

        await type(editor(), '{"v": "mine"}')
        server.draft = draftAt(2, { project: { slug: 'shop', name: 'Shop' } })
        await press('Save')
        await press('Load the latest configuration')
        await press('Publish')

        expect(router.state.location.pathname).toBe('/projects/shop')
        expect(
            (container.querySelector('textarea[aria-label="Your edits, not saved"]') as HTMLTextAreaElement)
                ?.value
        ).toBe('{"v": "mine"}')
        expect(router.state.location.state.kept).toBeUndefined()
    })

    it('sets nothing aside when the latest could not be loaded', async () => {
        server.draft = draftAt(1)
        await render('/projects/web')

        await type(editor(), '{"v": "mine"}')
        server.draft = draftAt(2)
        await press('Save')
        server.stripEtag = true
        await press('Load the latest configuration')

        expect(alert()).toContain('without an ETag')
        expect(editor().value).toBe('{"v": "mine"}')
        expect(container.querySelector('textarea[aria-label="Your edits, not saved"]')).toBeNull()
    })

    it('keeps a reason to what the server stores, and counts it', async () => {
        server.userId = 'u-approver'
        server.draft = { ...draftAt(2), status: 'pending_approval', editors: ['u-author'] }
        await render('/projects/web')

        const reason = [...container.querySelectorAll('textarea')].find((field) =>
            field.closest('label')?.textContent?.startsWith('What to change')
        ) as HTMLTextAreaElement
        expect(reason.maxLength).toBe(2000)
        await type(reason, 'Name the channel')
        expect(container.textContent).toContain('16 of 2,000 characters')
    })

    it('forgets a project it created once the next one fails', async () => {
        server.permissions = ['project.create']
        await render('/projects')

        const [name, slug] = [...container.querySelectorAll('input')] as HTMLInputElement[]
        await type(name as HTMLInputElement, 'Shop')
        await type(slug as HTMLInputElement, 'shop')
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()
        expect(container.textContent).toContain('Created Shop.')

        server.createProblem = {
            status: 409,
            body: { code: 'project.slug_taken', detail: 'This organization already has a project shop.' }
        }
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()
        expect(alert()).toContain('already has a project shop')
        expect(container.textContent).not.toContain('Created Shop.')
    })

    it('tells someone in no organization to ask for an invitation', async () => {
        server.inOrganization = false
        await render('/gate')

        expect(container.textContent).toContain('You are not in an organization yet')
        expect(container.textContent).not.toContain('inside')
    })

    it('tells whoever lacks a page’s permission which one it needs', async () => {
        server.permissions = []
        await render('/gate')

        expect(container.textContent).toContain('it needs project.publish')
        expect(container.textContent).not.toContain('inside')
    })
})
