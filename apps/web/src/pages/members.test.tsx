// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The members page, with the real router and queries against a scripted server: the member list, the
// invitation form, the link shown once, passkey confirmation and withdrawing through a dialog.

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
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { InvitationView, MemberView } from '../api.ts'
import { chooseLocale } from '../i18n.ts'
import { createQueryClient } from '../query-client.ts'
import { Members } from './members.tsx'

const passkey = vi.hoisted(() => ({ signIn: vi.fn(async () => {}) }))
vi.mock('../passkey.ts', () => ({ signInWithPasskey: passkey.signIn }))

const owner: MemberView = { id: 'm-1', userId: 'u-1', name: 'Alice', email: 'alice@acme.test', role: 'owner' }
const admin: MemberView = { id: 'm-2', userId: 'u-2', name: 'Bob', email: 'bob@acme.test', role: 'admin' }
const member: MemberView = {
    id: 'm-3',
    userId: 'u-3',
    name: 'Carol',
    email: 'carol@acme.test',
    role: 'member'
}

const openInvite: InvitationView = {
    id: 'i-1',
    email: 'new.hire@acme.test',
    role: 'member',
    invitedBy: 'Alice',
    usable: true,
    expiresAt: '2026-12-14T09:00:00.000Z',
    createdAt: '2026-12-07T09:00:00.000Z'
}
const deadInvite: InvitationView = {
    id: 'i-2',
    email: 'old.hire@acme.test',
    role: 'admin, auditor',
    invitedBy: 'Bob',
    usable: false,
    expiresAt: '2026-12-14T09:00:00.000Z',
    createdAt: '2026-12-06T09:00:00.000Z'
}

type Answer = { status: number; body: Record<string, unknown> }
const failure = (from: { status: number; body: Record<string, unknown> } | null): Response | null =>
    from && new Response(JSON.stringify(from.body), { status: from.status })
const refusal = (status: number, code: string, detail: string): Answer => ({ status, body: { code, detail } })

const server = {
    signedIn: true,
    userId: 'u-1',
    meDelay: 0,
    permissions: ['org.manage'] as string[],
    organizations: [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
    working: 'o-1' as string | null,
    members: [owner, admin, member],
    invitations: [openInvite, deadInvite],
    membersError: null as Answer | null,
    invitationsError: null as Answer | null,
    membersHeld: null as Promise<Response> | null,
    invitationsHeld: null as Promise<Response> | null,
    inviteHeld: null as Promise<Response> | null,
    inviteRefusal: null as Answer | null,
    withdrawRefusal: null as Answer | null,
    withdrawHeld: null as Promise<Response> | null,
    updateRefusal: null as Answer | null,
    removeRefusal: null as Answer | null,
    leaveRefusal: null as Answer | null,
    updateHeld: null as Promise<Response> | null,
    removeHeld: null as Promise<Response> | null,
    leaveHeld: null as Promise<Response> | null,
    cancelDeadOnRefusal: false,
    requests: [] as Array<{
        method: string
        url: string
        headers: Record<string, string>
        body: unknown
    }>,
    nextInvitation: 1
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

function respond(url: string, init: RequestInit = {}): Response | Promise<Response> {
    const method = init.method ?? 'GET'
    const body = init.body === undefined ? undefined : JSON.parse(String(init.body))
    const headers = Object.fromEntries(
        Object.entries((init.headers ?? {}) as Record<string, string>).map(([name, value]) => [
            name.toLowerCase(),
            value
        ])
    )

    server.requests.push({ method, url, headers, body })

    if (url === '/api/v1/meta') {
        return json(200, { version: 't', auth: { providers: [], passkey: true } })
    }
    if (url === '/api/v1/me') {
        const answer = server.signedIn
            ? json(200, {
                  user: {
                      id: server.userId,
                      email: server.userId === 'u-1' ? 'alice@acme.test' : 'bob@acme.test',
                      name: server.userId === 'u-1' ? 'Alice' : 'Bob',
                      isInstanceAdmin: false
                  },
                  organizations: server.organizations,
                  activeOrganizationId: server.working,
                  workingOrganizationId: server.working,
                  permissions: server.permissions
              })
            : json(401, { code: 'auth.unauthenticated', detail: 'Sign in to continue.' })

        return server.meDelay
            ? new Promise<Response>((resolve) => setTimeout(() => resolve(answer), server.meDelay))
            : answer
    }
    if (
        !server.organizations.some((each) => each.id === 'o-1') &&
        (url === '/api/v1/org/members' || url.startsWith('/api/v1/org/invitations'))
    ) {
        return json(403, {
            code: 'auth.forbidden',
            detail: 'You are not a member of this organization.'
        })
    }
    if (url === '/api/v1/org/members') {
        const held = server.membersHeld

        if (held) {
            server.membersHeld = null
            return held
        }
        const refused = failure(server.membersError)

        if (refused) return refused
        return json(200, { items: server.members })
    }
    if (url === '/api/v1/org/invitations' && method === 'GET') {
        const held = server.invitationsHeld

        if (held) {
            server.invitationsHeld = null
            return held
        }
        const refused = failure(server.invitationsError)

        if (refused) return refused
        return json(200, { items: server.invitations })
    }
    if (url === '/api/v1/org/invitations' && method === 'POST') {
        const held = server.inviteHeld

        if (held) {
            server.inviteHeld = null
            return held
        }
        const refused = server.inviteRefusal

        if (refused) {
            server.inviteRefusal = null
            if (server.cancelDeadOnRefusal) {
                server.invitations = server.invitations.filter((each) => each.usable)
            }
            return json(refused.status, refused.body)
        }
        const input = body as { email: string; role: InvitationView['role'] }
        const n = server.nextInvitation++
        const invitation: InvitationView = {
            id: `made-${n}`,
            email: input.email.toLowerCase(),
            role: input.role,
            invitedBy: 'Alice',
            usable: true,
            expiresAt: '2026-12-21T09:00:00.000Z',
            createdAt: '2026-12-14T09:00:00.000Z'
        }

        server.invitations = [invitation, ...server.invitations]
        return json(201, {
            invitation,
            link: `https://grant.test/invitations/${invitation.id}#token=secret-${n}`
        })
    }
    if (url === '/api/auth/organization/update-member-role' && method === 'POST') {
        const held = server.updateHeld
        if (held) {
            server.updateHeld = null
            return held
        }
        const refused = server.updateRefusal
        if (refused) {
            server.updateRefusal = null
            return json(refused.status, refused.body)
        }
        const input = body as { memberId: string; role: string }
        const member = server.members.find((each) => each.id === input.memberId)
        if (!member) return json(400, { code: 'MEMBER_NOT_FOUND', message: 'There is no such member.' })
        member.role = input.role
        if (member.userId === server.userId && input.role === 'member') {
            server.permissions = []
        }
        return json(200, {
            id: member.id,
            userId: member.userId,
            organizationId: 'o-1',
            role: member.role,
            createdAt: '2026-12-07T09:00:00.000Z'
        })
    }
    if (url === '/api/auth/organization/remove-member' && method === 'POST') {
        const held = server.removeHeld
        if (held) {
            server.removeHeld = null
            return held
        }
        const refused = server.removeRefusal
        if (refused) {
            server.removeRefusal = null
            return json(refused.status, refused.body)
        }
        const input = body as { memberIdOrEmail: string }
        const member = server.members.find((each) => each.id === input.memberIdOrEmail)
        if (!member) return json(400, { code: 'MEMBER_NOT_FOUND', message: 'There is no such member.' })
        server.members = server.members.filter((each) => each.id !== member.id)
        return json(200, {
            member: {
                id: member.id,
                userId: member.userId,
                organizationId: 'o-1',
                role: member.role,
                createdAt: '2026-12-07T09:00:00.000Z'
            }
        })
    }
    if (url === '/api/auth/organization/leave' && method === 'POST') {
        const held = server.leaveHeld
        if (held) {
            server.leaveHeld = null
            return held.then((response) => {
                if (response.status === 200) {
                    server.members = server.members.filter((each) => each.userId !== server.userId)
                    server.organizations = []
                    server.working = null
                }
                return response
            })
        }
        const refused = server.leaveRefusal
        if (refused) {
            server.leaveRefusal = null
            return json(refused.status, refused.body)
        }
        const member = server.members.find((each) => each.userId === server.userId)
        if (!member) return json(400, { code: 'MEMBER_NOT_FOUND', message: 'There is no such member.' })
        server.members = server.members.filter((each) => each.id !== member.id)
        server.organizations = server.organizations.filter((each) => each.id !== 'o-1')
        server.working = null
        return json(200, {
            id: member.id,
            userId: member.userId,
            organizationId: 'o-1',
            role: member.role,
            createdAt: '2026-12-07T09:00:00.000Z',
            user: { id: member.userId, name: member.name, email: member.email, image: null }
        })
    }
    const withdrawing = /^\/api\/v1\/org\/invitations\/(.+)$/.exec(url)

    if (withdrawing && method === 'DELETE') {
        const held = server.withdrawHeld

        if (held) {
            server.withdrawHeld = null
            return held.then((response) => {
                if (response.status === 204) {
                    server.invitations = server.invitations.filter((each) => each.id !== withdrawing[1])
                }
                return response
            })
        }
        const refused = server.withdrawRefusal

        if (refused) {
            server.withdrawRefusal = null
            return json(refused.status, refused.body)
        }
        server.invitations = server.invitations.filter((each) => each.id !== withdrawing[1])
        return new Response(null, { status: 204 })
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

async function render(path = '/members') {
    const rootRoute = createRootRoute()
    const router = createRouter({
        routeTree: rootRoute.addChildren([
            createRoute({ getParentRoute: () => rootRoute, path: '/', component: () => 'home' }),
            createRoute({ getParentRoute: () => rootRoute, path: '/login', component: () => 'login' }),
            createRoute({
                getParentRoute: () => rootRoute,
                path: '/organizations',
                component: () => 'organizations'
            }),
            createRoute({ getParentRoute: () => rootRoute, path: '/members', component: Members })
        ]),
        history: createMemoryHistory({ initialEntries: [path] })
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

const buttons = () => [...container.querySelectorAll('button')]
const button = (words: string) =>
    buttons().find((each) => each.textContent === words) as HTMLButtonElement | undefined
const press = async (words: string) => {
    const target = button(words)

    if (!target) throw new Error(`No button "${words}" in: ${container.textContent}`)
    await act(async () => target.click())
    await settle()
}
const field = (label: string) =>
    container.querySelector(
        `[id="${[...container.querySelectorAll('label')].find((each) => each.textContent === label)?.htmlFor}"]`
    ) as HTMLInputElement | HTMLSelectElement
const type = async (label: string, value: string) => {
    const input = field(label) as HTMLInputElement

    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
    })
}
const choose = async (label: string, value: string) => {
    const select = field(label) as HTMLSelectElement

    await act(async () => {
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
}
const submit = async () => {
    await act(async () => container.querySelector('form')?.requestSubmit())
    await settle()
}
const dialog = () => container.querySelector('dialog')
const dialogButton = (words: string) =>
    [...(dialog()?.querySelectorAll('button') ?? [])].find((each) => each.textContent === words) as
        | HTMLButtonElement
        | undefined
const inDialog = async (words: string) => {
    const target = [...(dialog()?.querySelectorAll('button') ?? [])].find(
        (each) => each.textContent === words
    )

    if (!target) throw new Error(`No "${words}" button in the dialog`)
    await act(async () => target.click())
    await settle()
}
const withdrawButton = (email: string) =>
    buttons().find((each) => each.textContent === `Withdraw ${email}`) as HTMLButtonElement
const memberRow = (email: string) =>
    [...container.querySelectorAll('tbody tr')].find((row) => row.textContent?.includes(email))
const memberAction = (email: string, label: string) =>
    [...(memberRow(email)?.querySelectorAll('button') ?? [])].find(
        (each) => each.getAttribute('aria-label') === label
    ) as HTMLButtonElement | undefined
const stored = () =>
    [window.localStorage, window.sessionStorage].flatMap((store) =>
        Array.from({ length: store.length }, (_, at) => {
            const key = store.key(at) ?? ''

            return `${key}=${store.getItem(key) ?? ''}`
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

beforeEach(() => {
    Object.assign(server, {
        signedIn: true,
        userId: 'u-1',
        meDelay: 0,
        permissions: ['org.manage'],
        organizations: [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
        working: 'o-1',
        members: [{ ...owner }, { ...admin }, { ...member }],
        invitations: [openInvite, deadInvite],
        membersError: null,
        invitationsError: null,
        membersHeld: null,
        invitationsHeld: null,
        inviteHeld: null,
        inviteRefusal: null,
        withdrawRefusal: null,
        withdrawHeld: null,
        updateRefusal: null,
        removeRefusal: null,
        leaveRefusal: null,
        updateHeld: null,
        removeHeld: null,
        leaveHeld: null,
        cancelDeadOnRefusal: false,
        requests: [],
        nextInvitation: 1
    })
    passkey.signIn.mockClear()
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => respond(url, init))
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    queries = createQueryClient()
})

afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    await chooseLocale('en', false)
    vi.unstubAllGlobals()
    window.localStorage.clear()
    window.sessionStorage.clear()
})

describe('the members page', () => {
    it('lists the members, and the open invitations with what is known of each', async () => {
        server.invitations = [
            openInvite,
            deadInvite,
            { ...openInvite, id: 'i-3', email: 'gone@acme.test', invitedBy: null }
        ]
        server.members = [owner, admin, { ...member, role: 'member, auditor, constructor' }]
        await render()

        const tables = [...container.querySelectorAll('table.ledger')]
        expect(tables).toHaveLength(2)
        expect(tables[0]?.textContent).toContain('new.hire@acme.testInvited by AliceMember')
        expect(tables[0]?.textContent).toContain('Open')
        expect(tables[0]?.textContent).toContain('old.hire@acme.testInvited by BobAdmin, auditor')
        expect(tables[0]?.textContent).toContain('Link does not work')
        expect(tables[0]?.textContent).toContain('Whoever sent it may no longer give this role.')
        expect(tables[0]?.textContent).toContain('gone@acme.testInvited by someone no longer in GrantMember')
        expect(tables[1]?.textContent).toContain('Alicealice@acme.testOwner')
        expect(tables[1]?.textContent).toContain('Bobbob@acme.testAdmin')
        expect(tables[1]?.textContent).toContain('Carolcarol@acme.testMember, auditor, constructor')
        expect(
            server.requests.find(
                (request) => request.url === '/api/v1/org/invitations' && request.method === 'GET'
            )?.headers
        ).toMatchObject({ 'x-grant-organization': 'o-1', 'x-grant-viewer': 'u-1' })
    })

    it('offers the owner role only to owners', async () => {
        await render()

        expect([...(field('Role') as HTMLSelectElement).options].map((option) => option.textContent)).toEqual(
            ['Owner', 'Admin', 'Member']
        )

        await act(async () => root.unmount())
        server.members = [admin, member]
        root = createRoot(container)
        queries = createQueryClient()
        await render()

        expect([...(field('Role') as HTMLSelectElement).options].map((option) => option.textContent)).toEqual(
            ['Admin', 'Member']
        )
    })

    it('creates a link it shows once, and keeps it out of the caches and storage', async () => {
        await render()

        expect(button('Create invitation link')).toBeDefined()
        expect(container.textContent).toContain('Pass it on yourself.')
        expect(container.textContent).not.toContain('Send invitation')
        expect(container.textContent).not.toContain('after you send it')

        await type('Email', '  New.Hire@acme.test ')
        await choose('Role', 'admin')
        await submit()

        expect(server.requests.filter((request) => request.method === 'POST')).toEqual([
            {
                method: 'POST',
                url: '/api/v1/org/invitations',
                headers: expect.objectContaining({
                    'x-grant-organization': 'o-1',
                    'x-grant-viewer': 'u-1'
                }),
                body: { email: 'New.Hire@acme.test', role: 'admin' }
            }
        ])
        const note = container.querySelector('[role="status"]')?.textContent ?? ''
        expect(note).toContain('Copy the invitation link for new.hire@acme.test now.')
        expect(note).toContain('https://grant.test/invitations/made-1#token=secret-1')
        expect(container.querySelector('table.ledger')?.textContent).toContain('new.hire@acme.test')
        expect(stored().join('\n')).not.toContain('secret-1')
        expect(cached()).not.toContain('secret-1')

        await press('Done')
        expect(container.textContent).not.toContain('secret-1')
        expect(stored().join('\n')).not.toContain('secret-1')
        expect(cached()).not.toContain('secret-1')
    })

    it('copies the link, and says how to copy it by hand when it cannot', async () => {
        await render()
        await type('Email', 'copy@acme.test')
        await submit()

        vi.stubGlobal('navigator', { ...navigator, clipboard: undefined })
        await press('Copy')
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('copy it yourself')

        const writeText = vi.fn(async () => {})
        vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
        await press('Copy')
        expect(writeText).toHaveBeenCalledWith('https://grant.test/invitations/made-1#token=secret-1')
        expect(button('Copied')).toBeDefined()
    })

    it('asks for a passkey confirmation where the server does, then creates the link again', async () => {
        server.inviteRefusal = {
            status: 403,
            body: {
                code: 'auth.step_up_required',
                detail: 'Inviting an admin or owner needs a passkey confirmation from the last 5 minutes. Confirm with your passkey, then send the request again.'
            }
        }
        await render()
        await type('Email', 'boss@acme.test')
        await choose('Role', 'admin')
        await submit()

        expect(container.textContent).toContain('Confirm with your passkey')
        await press('Confirm with your passkey')

        expect(passkey.signIn).toHaveBeenCalledOnce()
        expect(server.requests.filter((request) => request.method === 'POST')).toHaveLength(2)
        expect(container.querySelector('[role="status"]')?.textContent).toContain('boss@acme.test')
        expect(container.querySelector('[role="status"]')?.textContent).toContain('secret-1')
    })

    it('says to add a passkey when there is none to confirm with', async () => {
        server.inviteRefusal = {
            status: 403,
            body: {
                code: 'auth.passkey_required',
                detail: 'Inviting an admin or owner needs a passkey confirmation from the last 5 minutes, and you have no passkey yet. Add one on the Passkeys page of the dashboard (/account/passkeys), then confirm with it and send the request again.'
            }
        }
        await render()
        await type('Email', 'boss@acme.test')
        await choose('Role', 'admin')
        await submit()

        expect(container.querySelector('a[href="/account/passkeys"]')).not.toBeNull()
        expect(button('Confirm with your passkey')).toBeUndefined()
        expect(container.querySelector('[role="status"]')).toBeNull()
    })

    it('says what is wrong with an invitation beside its field, and why one is refused', async () => {
        server.inviteRefusal = {
            status: 422,
            body: {
                code: 'validation.failed',
                detail: 'Send {"email": "…", "role": "owner", "admin" or "member"}.',
                errors: [
                    { pointer: '/email', code: 'invalid_format', message: 'Enter a valid email address.' }
                ]
            }
        }
        await render()
        await type('Email', 'not-an-email')
        await submit()

        const alert = container.querySelector('[role="alert"]')?.textContent ?? ''
        expect(alert).toBe('Check the marked fields.')
        expect(alert).not.toContain('Send {"email"')
        const email = field('Email') as HTMLInputElement
        expect(email.getAttribute('aria-invalid')).toBe('true')
        const described = email.getAttribute('aria-describedby')?.split(' ') ?? []
        expect(described.map((id) => container.querySelector(`[id="${id}"]`)?.textContent)).toContain(
            'Error: Enter a valid email address.'
        )
        expect(container.querySelector('[role="status"]')).toBeNull()

        server.inviteRefusal = {
            status: 409,
            body: {
                code: 'invitation.already_invited',
                detail: 'This address has an open invitation. Withdraw it, then invite again for a new link.'
            }
        }
        await type('Email', 'again@acme.test')
        await submit()

        expect(container.querySelector('[role="alert"]')?.textContent).toContain(
            'Withdraw it, then invite again'
        )
        expect(container.querySelector('[role="status"]')).toBeNull()
    })

    it('does not show or keep a link whose answer arrives after the page stopped', async () => {
        await render()
        let release = (_response: Response) => {}
        server.inviteHeld = new Promise<Response>((resolve) => {
            release = resolve
        })
        await type('Email', 'late@acme.test')
        await submit()
        expect(server.requests.filter((request) => request.method === 'POST')).toHaveLength(1)

        server.organizations = [...server.organizations, { id: 'o-2', name: 'Other', slug: 'other' }]
        server.working = 'o-2'
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()
        expect(container.textContent).toContain('this page for Acme stopped')

        await act(async () => {
            release(
                json(201, {
                    invitation: { ...openInvite, id: 'late-1', email: 'late@acme.test' },
                    link: 'https://grant.test/invitations/late-1#token=late-secret-1'
                })
            )
        })
        await settle()
        expect(container.textContent).not.toContain('late-secret-1')
        expect(cached()).not.toContain('late-secret-1')
        expect(stored().join('\n')).not.toContain('late-secret-1')

        server.working = 'o-1'
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()
        expect(container.textContent).not.toContain('late-secret-1')
    })

    it('does not retry after a stop while a passkey is asked for, even back in the organization', async () => {
        server.inviteRefusal = refusal(403, 'auth.step_up_required', 'Confirm with your passkey.')
        await render()
        await type('Email', 'boss@acme.test')
        await choose('Role', 'admin')
        await submit()

        let release = () => {}
        passkey.signIn.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    release = resolve
                })
        )
        await press('Confirm with your passkey')

        server.organizations = [...server.organizations, { id: 'o-2', name: 'Other', slug: 'other' }]
        server.working = 'o-2'
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()
        server.working = 'o-1'
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()

        await act(async () => {
            release()
        })
        await settle()

        expect(passkey.signIn).toHaveBeenCalledOnce()
        expect(server.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
        expect(container.textContent).not.toContain('secret-1')
    })

    it('forgets a refused invitation as soon as the email or role changes', async () => {
        server.inviteRefusal = refusal(403, 'auth.step_up_required', 'Confirm with your passkey.')
        await render()
        await type('Email', 'boss@acme.test')
        await choose('Role', 'admin')
        await submit()
        expect(button('Confirm with your passkey')).toBeDefined()

        await type('Email', 'new@acme.test')
        expect(button('Confirm with your passkey')).toBeUndefined()

        server.inviteRefusal = {
            status: 422,
            body: {
                code: 'validation.failed',
                detail: 'Choose a role.',
                errors: [{ pointer: '/role', code: 'invalid_value', message: 'Choose a role.' }]
            }
        }
        await submit()
        expect((field('Role') as HTMLSelectElement).getAttribute('aria-invalid')).toBe('true')
        await choose('Role', 'member')
        expect((field('Role') as HTMLSelectElement).getAttribute('aria-invalid')).toBeNull()
        expect(container.querySelector('[role="alert"]')).toBeNull()
    })

    it('reads the invitations again after a refused invitation, because dead ones may be gone', async () => {
        server.cancelDeadOnRefusal = true
        server.inviteRefusal = refusal(409, 'invitation.limit', 'No room for another open invitation.')
        await render()
        expect(container.querySelector('table.ledger')?.textContent).toContain('old.hire@acme.test')
        const reads = () =>
            server.requests.filter(
                (request) => request.url === '/api/v1/org/invitations' && request.method === 'GET'
            ).length
        expect(reads()).toBe(1)

        await type('Email', 'new@acme.test')
        await submit()

        expect(reads()).toBe(2)
        expect(container.querySelector('table.ledger')?.textContent).not.toContain('old.hire@acme.test')
    })

    it('clears a refused invitation when the passkey prompt ends after a stop without confirming', async () => {
        server.inviteRefusal = refusal(403, 'auth.step_up_required', 'Confirm with your passkey.')
        await render()
        await type('Email', 'boss@acme.test')
        await choose('Role', 'admin')
        await submit()
        expect(button('Confirm with your passkey')).toBeDefined()

        let rejectPrompt = (_error: Error) => {}
        passkey.signIn.mockImplementationOnce(
            () =>
                new Promise<void>((_resolve, reject) => {
                    rejectPrompt = reject
                })
        )
        await press('Confirm with your passkey')

        server.organizations = [...server.organizations, { id: 'o-2', name: 'Other', slug: 'other' }]
        server.working = 'o-2'
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()
        server.working = 'o-1'
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()

        await act(async () => {
            rejectPrompt(new Error('The passkey prompt was closed.'))
        })
        await settle()

        expect(server.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
        expect(button('Confirm with your passkey')).toBeUndefined()
        expect(container.textContent).not.toContain('The passkey prompt was closed.')
    })

    it('resets Copied on a failed copy and ignores a copy that settles after the link is gone', async () => {
        await render()
        await type('Email', 'copy@acme.test')
        await submit()
        const writeText = vi.fn(async () => {})
        vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
        await press('Copy')
        expect(button('Copied')).toBeDefined()

        vi.stubGlobal('navigator', { ...navigator, clipboard: undefined })
        await press('Copied')
        expect(button('Copy')).toBeDefined()
        expect(button('Copied')).toBeUndefined()
        expect(container.querySelector('[role="alert"]')?.textContent).toContain(
            'cannot copy (it needs https)'
        )

        vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
        await press('Copy')
        expect(button('Copied')).toBeDefined()
        writeText.mockRejectedValueOnce(new Error('Clipboard refused.'))
        await press('Copied')
        expect(button('Copy')).toBeDefined()
        expect(button('Copied')).toBeUndefined()
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('could not copy the link')

        let rejectCopy = (_error: Error) => {}
        writeText.mockImplementationOnce(
            () =>
                new Promise<void>((_resolve, reject) => {
                    rejectCopy = reject
                })
        )
        await press('Copy')
        await press('Done')
        await act(async () => {
            rejectCopy(new Error('Clipboard refused late.'))
        })
        await settle()
        expect(container.textContent).not.toContain('could not copy the link')
        expect(container.querySelector('[role="status"]')).toBeNull()
    })

    it('does not show another viewer’s cached invitations before their own are read', async () => {
        await render()
        expect(container.textContent).toContain('new.hire@acme.test')
        await act(async () => root.unmount())

        server.userId = 'u-2'
        server.invitations = [{ ...openInvite, id: 'i-bob', email: 'bob-see@acme.test' }]
        let release = (_response: Response) => {}
        server.invitationsHeld = new Promise<Response>((resolve) => {
            release = resolve
        })
        root = createRoot(container)
        await act(async () => {
            queries.removeQueries({ queryKey: ['me'] })
        })
        await render()

        expect(container.textContent).not.toContain('new.hire@acme.test')
        expect(container.textContent).toContain('Loading invitations…')
        await act(async () => {
            release(json(200, { items: server.invitations }))
        })
        await settle()
        expect(container.textContent).toContain('bob-see@acme.test')
    })

    it('asks before withdrawing an invitation, withdraws it when confirmed, and keeps the keyboard near', async () => {
        await render()
        await act(async () => withdrawButton('new.hire@acme.test').click())
        await settle()

        expect(dialog()?.textContent).toContain('Withdraw the invitation for new.hire@acme.test?')
        expect(dialog()?.textContent).toContain('Its link stops working at once.')
        await inDialog('Cancel')
        expect(dialog()).toBeNull()
        expect(server.requests.some((request) => request.method === 'DELETE')).toBe(false)

        await act(async () => withdrawButton('new.hire@acme.test').click())
        await settle()
        await inDialog('Withdraw')

        expect(dialog()).toBeNull()
        expect(
            server.requests
                .filter((request) => request.method === 'DELETE')
                .map(({ url, headers }) => ({ url, headers }))
        ).toEqual([
            {
                url: '/api/v1/org/invitations/i-1',
                headers: expect.objectContaining({
                    'x-grant-organization': 'o-1',
                    'x-grant-viewer': 'u-1'
                })
            }
        ])
        expect(container.querySelector('table.ledger')?.textContent).not.toContain('new.hire@acme.test')
        expect(document.activeElement).toBe(withdrawButton('old.hire@acme.test'))

        await act(async () => withdrawButton('old.hire@acme.test').click())
        await settle()
        await inDialog('Withdraw')

        expect(container.textContent).toContain('No open invitations.')
        const heading = [...container.querySelectorAll('h2')].find(
            (each) => each.textContent === 'Open invitations'
        )
        expect(document.activeElement).toBe(heading)
    })

    it('says why withdrawing failed, keeps the keyboard near and reads the list again', async () => {
        server.withdrawRefusal = {
            status: 404,
            body: {
                code: 'not_found',
                detail: 'This organization has no open invitation with that id: it may have been taken, withdrawn or expired.'
            }
        }
        await render()
        server.invitations = [deadInvite]
        await act(async () => withdrawButton('new.hire@acme.test').click())
        await settle()
        await inDialog('Withdraw')

        expect(container.querySelector('[role="alert"]')?.textContent).toContain('may have been taken')
        expect(container.querySelector('[role="status"]')).toBeNull()
        expect(container.querySelector('table.ledger')?.textContent).not.toContain('new.hire@acme.test')
        expect(document.activeElement).toBe(withdrawButton('old.hire@acme.test'))
    })

    it('clears the shown link when its invitation is withdrawn', async () => {
        await render()
        await type('Email', 'copy@acme.test')
        await submit()
        expect(container.querySelector('[role="status"]')?.textContent).toContain('secret-1')

        await act(async () => withdrawButton('copy@acme.test').click())
        await settle()
        await inDialog('Withdraw')

        expect(container.querySelector('[role="status"]')).toBeNull()
        expect(container.textContent).not.toContain('secret-1')
    })

    it('drops a withdrawal that fails after the page stopped, and shows no note when it returns', async () => {
        await render()
        let release = (_response: Response) => {}
        server.withdrawHeld = new Promise<Response>((resolve) => {
            release = resolve
        })
        await act(async () => withdrawButton('new.hire@acme.test').click())
        await settle()
        await inDialog('Withdraw')

        server.organizations = [...server.organizations, { id: 'o-2', name: 'Other', slug: 'other' }]
        server.working = 'o-2'
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()
        expect(container.textContent).toContain('this page for Acme stopped')

        await act(async () => {
            release(json(409, { code: 'auth.organization_changed', detail: 'Now in another organization.' }))
        })
        await settle()
        expect(container.textContent).not.toContain('Now in another organization.')

        server.working = 'o-1'
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()
        expect(container.textContent).not.toContain('Now in another organization.')
    })

    it('lets Escape close the withdrawal dialog while the withdrawal is still under way', async () => {
        await render()
        let release = (_response: Response) => {}
        server.withdrawHeld = new Promise<Response>((resolve) => {
            release = resolve
        })
        await act(async () => withdrawButton('new.hire@acme.test').click())
        await settle()
        await inDialog('Withdraw')
        expect(dialog()).not.toBeNull()

        await act(async () => {
            ;(dialog() as HTMLDialogElement).close()
        })
        await settle()
        expect(dialog()).toBeNull()

        await act(async () => {
            release(new Response(null, { status: 204 }))
        })
        await settle()
        expect(container.querySelector('table.ledger')?.textContent).not.toContain('new.hire@acme.test')
    })

    it('holds withdrawal still while a passkey confirmation is under way', async () => {
        server.inviteRefusal = refusal(403, 'auth.step_up_required', 'Confirm with your passkey.')
        await render()
        await type('Email', 'boss@acme.test')
        await choose('Role', 'admin')
        await submit()
        let release = () => {}
        passkey.signIn.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    release = resolve
                })
        )
        await press('Confirm with your passkey')

        expect(withdrawButton('new.hire@acme.test').disabled).toBe(true)
        expect(withdrawButton('old.hire@acme.test').disabled).toBe(true)
        await act(async () => withdrawButton('new.hire@acme.test').click())
        await settle()
        expect(dialog()).toBeNull()

        await act(async () => {
            release()
        })
        await settle()
    })

    it('shows loading, empty and error states, and tries again', async () => {
        let releaseMembers = (_response: Response) => {}
        let releaseInvitations = (_response: Response) => {}
        server.membersHeld = new Promise<Response>((resolve) => {
            releaseMembers = resolve
        })
        server.invitationsHeld = new Promise<Response>((resolve) => {
            releaseInvitations = resolve
        })
        await render()

        expect(container.textContent).toContain('Loading members…')
        expect(container.textContent).toContain('Loading invitations…')
        await act(async () => {
            releaseMembers(json(200, { items: [] }))
            releaseInvitations(json(200, { items: [] }))
        })
        await settle()
        expect(container.textContent).toContain('No members yet.')
        expect(container.textContent).toContain('No open invitations.')

        server.members = [owner]
        server.membersError = {
            status: 404,
            body: { code: 'not_found', detail: 'The member list is unavailable.' }
        }
        server.invitationsError = {
            status: 404,
            body: { code: 'not_found', detail: 'The invitation list is unavailable.' }
        }
        await act(async () => root.unmount())
        root = createRoot(container)
        queries = createQueryClient()
        await render()
        expect(container.textContent).toContain('The member list is unavailable.')
        expect(container.textContent).toContain('The invitation list is unavailable.')

        server.membersError = null
        server.members = [owner]
        server.invitationsError = null
        server.invitations = [openInvite]
        for (const retry of buttons().filter((each) => each.textContent === 'Try again')) {
            await act(async () => retry.click())
        }
        await settle()
        expect(container.textContent).toContain('new.hire@acme.test')
        expect(container.textContent).toContain('Alice')
    })

    it('tells someone without org.manage whom to ask, without reading any member or invitation', async () => {
        server.permissions = ['project.create']
        await render()

        expect(container.textContent).toContain(
            'Only owners and admins of the organization can see its members'
        )
        expect(container.querySelector('form')).toBeNull()
        expect(container.querySelector('table')).toBeNull()
        expect(server.requests.filter((request) => request.url.startsWith('/api/v1/org/'))).toEqual([])
    })

    it('hides the lists when someone else signs in, even if their lists were cached', async () => {
        await render()
        expect(container.querySelectorAll('table.ledger')).toHaveLength(2)

        queries.setQueryData(['members', 'o-1', 'u-2'], {
            items: [{ ...admin, id: 'm-20', userId: 'u-2', name: 'Bob New' }]
        })
        queries.setQueryData(['invitations', 'o-1', 'u-2'], {
            items: [{ ...openInvite, id: 'i-20', email: 'bob-invite@acme.test' }]
        })
        server.userId = 'u-2'
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()

        expect(container.textContent).toContain('signed in since this page opened for alice@acme.test')
        for (const table of container.querySelectorAll('table.ledger')) {
            expect(table.closest('[hidden]')).not.toBeNull()
        }
    })

    it('stops showing members and invitations when the role no longer allows this page', async () => {
        await render()
        expect(container.querySelector('table.ledger')?.closest('[hidden]')).toBeNull()

        server.permissions = ['project.create']
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()

        expect(container.textContent).toContain('no longer allows this page')
        for (const table of container.querySelectorAll('table.ledger')) {
            expect(table.closest('[hidden]')).not.toBeNull()
        }
        const reads = () =>
            server.requests.filter(
                (request) => request.url === '/api/v1/org/invitations' && request.method === 'GET'
            ).length
        const before = reads()
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['invitations'] })
        })
        await settle()
        expect(reads()).toBe(before)
    })

    it('sends someone signed out to sign in, and someone in no organization to ask for an invitation', async () => {
        server.signedIn = false
        const router = await render()
        expect(router.state.location.pathname).toBe('/login')

        await act(async () => root.unmount())
        server.signedIn = true
        server.organizations = []
        root = createRoot(container)
        queries = createQueryClient()
        await render()
        expect(container.textContent).toContain('You are not in an organization yet')
        expect(container.querySelector('form')).toBeNull()
    })

    it('does not show another viewer’s cached members before their own are read', async () => {
        await render()
        expect(container.textContent).toContain('Alice')
        await act(async () => root.unmount())

        server.userId = 'u-2'
        server.members = [{ ...admin, id: 'm-20', userId: 'u-2', name: 'Bob New' }]
        let release = (_response: Response) => {}
        server.membersHeld = new Promise<Response>((resolve) => {
            release = resolve
        })
        root = createRoot(container)
        await act(async () => {
            queries.removeQueries({ queryKey: ['me'] })
        })
        await render()

        expect(container.textContent).not.toContain('alice@acme.test')
        expect(container.textContent).toContain('Loading members…')
        await act(async () => {
            release(json(200, { items: server.members }))
        })
        await settle()
        expect(container.textContent).toContain('Bob New')
    })

    it('waits to read the role before offering owner, and offers admin and member when it cannot read it', async () => {
        let release = (_response: Response) => {}
        server.membersHeld = new Promise<Response>((resolve) => {
            release = resolve
        })
        await render()

        const role = field('Role') as HTMLSelectElement
        expect(role.disabled).toBe(true)
        expect(container.textContent).toContain('Reading your role…')
        release(json(200, { items: server.members }))
        await settle()
        expect(role.disabled).toBe(false)
        expect([...role.options].map((option) => option.textContent)).toEqual(['Owner', 'Admin', 'Member'])

        await act(async () => root.unmount())
        server.membersError = refusal(404, 'not_found', 'The member list is unavailable.')
        root = createRoot(container)
        queries = createQueryClient()
        await render()

        const withoutOwner = field('Role') as HTMLSelectElement
        expect([...withoutOwner.options].map((option) => option.textContent)).toEqual(['Admin', 'Member'])
        expect(container.textContent).toContain('Owner is not offered because your role could not be read.')
    })

    it('reads the members again when an invitation is forbidden', async () => {
        server.inviteRefusal = refusal(403, 'auth.forbidden', 'You may not invite anyone.')
        await render()
        const reads = () =>
            server.requests.filter(
                (request) => request.url === '/api/v1/org/members' && request.method === 'GET'
            ).length
        expect(reads()).toBe(1)

        await type('Email', 'boss@acme.test')
        await submit()

        expect(reads()).toBe(2)
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('may not invite')
    })

    it('drops a shown link when a successful read no longer has its invitation', async () => {
        await render()
        await type('Email', 'gone@acme.test')
        await submit()
        expect(container.querySelector('[role="status"]')?.textContent).toContain('secret-1')

        server.invitations = server.invitations.filter((each) => each.id !== 'made-1')
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['invitations', 'o-1', 'u-1'] })
        })
        await settle()

        expect(container.querySelector('[role="status"]')).toBeNull()
        expect(container.textContent).not.toContain('secret-1')
    })

    it('drops a shown link when Withdraw finds its invitation gone', async () => {
        await render()
        await type('Email', 'gone@acme.test')
        await submit()
        expect(container.querySelector('[role="status"]')?.textContent).toContain('secret-1')

        server.withdrawRefusal = refusal(
            404,
            'not_found',
            'This organization has no open invitation with that id.'
        )
        await act(async () => withdrawButton('gone@acme.test').click())
        await settle()
        await inDialog('Withdraw')

        expect(container.querySelector('[role="status"]')).toBeNull()
        expect(container.textContent).not.toContain('secret-1')
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('no open invitation')
    })

    it('stops the form while a link waits and keeps the link from being replaced', async () => {
        await render()
        await type('Email', 'copy@acme.test')
        await submit()
        expect(container.textContent).toContain('Copy the link and press Done to invite someone else.')
        expect((field('Email') as HTMLInputElement).disabled).toBe(true)
        expect((field('Role') as HTMLSelectElement).disabled).toBe(true)
        expect(button('Create invitation link')?.disabled).toBe(true)

        await submit()
        const posts = () => server.requests.filter((request) => request.method === 'POST').length
        expect(posts()).toBe(1)
        expect(container.querySelector('[role="status"]')?.textContent).toContain('secret-1')

        await press('Done')
        expect((field('Email') as HTMLInputElement).disabled).toBe(false)
        expect(button('Create invitation link')?.disabled).toBe(false)
    })

    it('keeps the member actions while an invitation is being made, and only disables them', async () => {
        let release = (_response: Response) => {}
        server.inviteHeld = new Promise<Response>((resolve) => {
            release = resolve
        })
        await render()
        await type('Email', 'while.busy@acme.test')
        await submit()

        expect(memberRow('carol@acme.test')).toBeDefined()
        expect(memberAction('carol@acme.test', 'Change role for Carol')?.disabled).toBe(true)
        expect(memberAction('carol@acme.test', 'Remove Carol from the organization')?.disabled).toBe(true)

        await act(async () =>
            release(
                json(201, {
                    invitation: { ...openInvite, id: 'held-1', email: 'while.busy@acme.test' },
                    link: 'https://grant.test/invitations/held-1#token=held-secret'
                })
            )
        )
        await settle()
        expect(memberAction('carol@acme.test', 'Change role for Carol')?.disabled).toBe(false)
        expect(memberAction('carol@acme.test', 'Remove Carol from the organization')?.disabled).toBe(false)
    })

    it('frees the page and the focus before reading the list again after a failed withdrawal', async () => {
        await render()
        let releaseWithdraw = (_response: Response) => {}
        server.withdrawHeld = new Promise<Response>((resolve) => {
            releaseWithdraw = resolve
        })
        await act(async () => withdrawButton('new.hire@acme.test').click())
        await settle()
        let releaseInvitations = (_response: Response) => {}
        server.invitationsHeld = new Promise<Response>((resolve) => {
            releaseInvitations = resolve
        })
        await inDialog('Withdraw')

        await act(async () => {
            releaseWithdraw(json(500, { code: 'unavailable', detail: 'Not now.' }))
        })
        await settle()

        expect(dialog()).toBeNull()
        expect(button('Create invitation link')?.disabled).toBe(false)
        expect(document.activeElement).toBe(withdrawButton('new.hire@acme.test'))
        expect(container.textContent).toContain('Not now.')

        await act(async () => {
            releaseInvitations(json(200, { items: server.invitations }))
        })
        await settle()
    })

    it('closes the withdrawal dialog when the role no longer allows the page', async () => {
        await render()
        await act(async () => withdrawButton('new.hire@acme.test').click())
        await settle()
        expect(dialog()).not.toBeNull()

        server.permissions = ['project.create']
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()

        expect(dialog()).toBeNull()
        expect(container.textContent).toContain('no longer allows this page')

        server.permissions = ['org.manage']
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()
        expect(dialog()).toBeNull()
    })

    it('reads the invitations again after a withdrawal that lands', async () => {
        await render()
        const reads = () =>
            server.requests.filter(
                (request) => request.url === '/api/v1/org/invitations' && request.method === 'GET'
            ).length
        expect(reads()).toBe(1)

        await act(async () => withdrawButton('new.hire@acme.test').click())
        await settle()
        await inDialog('Withdraw')

        expect(reads()).toBe(2)
    })

    it('does not confirm with a passkey while the page is busy with a withdrawal', async () => {
        server.inviteRefusal = refusal(403, 'auth.step_up_required', 'Confirm with your passkey.')
        await render()
        await type('Email', 'boss@acme.test')
        await choose('Role', 'admin')
        await submit()
        expect(button('Confirm with your passkey')?.disabled).toBe(false)

        let release = (_response: Response) => {}
        server.withdrawHeld = new Promise<Response>((resolve) => {
            release = resolve
        })
        await act(async () => withdrawButton('new.hire@acme.test').click())
        await settle()
        await inDialog('Withdraw')

        expect(button('Confirm with your passkey')?.disabled).toBe(true)
        await act(async () => {
            release(new Response(null, { status: 204 }))
        })
        await settle()
        expect(button('Confirm with your passkey')?.disabled).toBe(false)
    })
})

describe('changing a member’s role', () => {
    it('shows what the role is and what it will be, then changes it at once', async () => {
        const keyWarnings: unknown[][] = []
        const spy = vi.spyOn(console, 'error').mockImplementation((...args) => {
            if (String(args[0]).includes('unique "key"')) keyWarnings.push(args)
        })
        onTestFinished(() => spy.mockRestore())
        await render()
        const change = memberAction('carol@acme.test', 'Change role for Carol')
        expect(change).toBeDefined()
        await act(async () => change?.click())
        await settle()

        expect(dialog()?.textContent).toContain('Change role for Carol')
        expect(dialog()?.textContent).toContain(
            'Now Carol is a member and can create projects but cannot manage the organization or its members.'
        )
        const text = dialog()?.textContent ?? ''
        const currentAt = text.indexOf('Now Carol is a member')
        const selectAt = text.indexOf('New role')
        const nextAt = text.indexOf('As a member')
        expect(currentAt).toBeGreaterThanOrEqual(0)
        expect(selectAt).toBeGreaterThan(currentAt)
        expect(nextAt).toBeGreaterThan(selectAt)
        expect(dialogButton('Change role')?.disabled).toBe(true)
        expect(dialog()?.textContent).toContain(
            'As a member, this person can create projects but cannot manage the organization or its members.'
        )
        expect(dialog()?.textContent).not.toContain('needs a passkey confirmation')

        await choose('New role', 'admin')
        await settle()
        expect((field('New role') as HTMLSelectElement).value).toBe('admin')
        expect(dialogButton('Change role')?.disabled).toBe(false)
        expect(dialog()?.textContent).toContain(
            'As an admin, this person can manage the organization, its members and its connections.'
        )
        expect(dialog()?.textContent).toContain('needs a passkey confirmation')

        await inDialog('Change role')

        expect(
            server.requests.find((request) => request.url === '/api/auth/organization/update-member-role')
        ).toMatchObject({
            method: 'POST',
            headers: expect.objectContaining({
                'x-grant-organization': 'o-1',
                'x-grant-viewer': 'u-1'
            }),
            body: { organizationId: 'o-1', memberId: 'm-3', role: 'admin' }
        })
        expect(memberRow('carol@acme.test')?.textContent).toContain('Admin')
        expect(container.textContent).toContain('Now Carol is Admin.')
        expect(dialog()).toBeNull()
        expect(document.activeElement?.getAttribute('aria-label')).toBe('Change role for Carol')
        expect(keyWarnings).toEqual([])
    })

    it('offers only Admin and Member to an admin, who cannot change an owner', async () => {
        server.userId = 'u-2'
        server.members = [owner, admin, member]
        await render()

        expect(memberRow('alice@acme.test')?.querySelectorAll('button')).toHaveLength(0)
        expect(container.textContent).toContain(
            'An admin can change admins and members. Only an owner can change an owner.'
        )
        expect(memberAction('bob@acme.test', 'Change role for Bob')).toBeDefined()
        expect(memberAction('carol@acme.test', 'Change role for Carol')).toBeDefined()

        await act(async () => memberAction('carol@acme.test', 'Change role for Carol')?.click())
        await settle()
        expect([...(field('New role') as HTMLSelectElement).options].map((each) => each.textContent)).toEqual(
            ['Admin', 'Member']
        )
    })

    it('asks for a passkey when the server does, then sends the change again', async () => {
        server.updateRefusal = refusal(
            403,
            'auth.step_up_required',
            'Making someone an admin needs a passkey confirmation from the last 5 minutes.'
        )
        await render()
        await act(async () => memberAction('carol@acme.test', 'Change role for Carol')?.click())
        await settle()
        await choose('New role', 'admin')
        await settle()
        await inDialog('Change role')

        expect(dialog()?.textContent).toContain('Making someone an admin needs a passkey confirmation')
        await press('Confirm with your passkey')

        expect(passkey.signIn).toHaveBeenCalledOnce()
        expect(
            server.requests.filter((request) => request.url === '/api/auth/organization/update-member-role')
        ).toHaveLength(2)
        expect(memberRow('carol@acme.test')?.textContent).toContain('Admin')
        expect(dialog()).toBeNull()
    })

    it('says the server’s refusal in the dialog and leaves the member as they were', async () => {
        server.updateRefusal = {
            status: 400,
            body: {
                code: 'YOU_CANNOT_LEAVE_THE_ORGANIZATION_WITHOUT_AN_OWNER',
                message: 'You cannot leave the organization without an owner.'
            }
        }
        await render()
        await act(async () => memberAction('carol@acme.test', 'Change role for Carol')?.click())
        await settle()
        await choose('New role', 'owner')
        await settle()
        await inDialog('Change role')

        expect(dialog()?.textContent).toContain('You cannot leave the organization without an owner.')
        expect(memberRow('carol@acme.test')?.textContent).toContain('Member')
        await inDialog('Cancel')
        expect(dialog()).toBeNull()
    })

    it('does not let the only owner lower their own role or leave', async () => {
        server.members = [owner]
        await render()

        expect(memberAction('alice@acme.test', 'Change role for Alice')).toBeUndefined()
        expect(button('Leave organization')?.disabled).toBe(true)
        expect(container.textContent).toContain(
            'You are the only owner, so you cannot lower your role or leave. Make someone else an owner first.'
        )
        expect(container.textContent).toContain('You will no longer see this organization or its projects.')
    })

    it('waits for the member list before offering Leave, and offers it when the list failed', async () => {
        server.members = [owner]
        let release = (_response: Response) => {}
        server.membersHeld = new Promise<Response>((resolve) => {
            release = resolve
        })
        await render()

        expect(button('Leave organization')?.disabled).toBe(true)
        expect(container.textContent).not.toContain(
            'You are the only owner, so you cannot lower your role or leave.'
        )

        release(json(200, { items: server.members }))
        await settle()
        expect(button('Leave organization')?.disabled).toBe(true)
        expect(container.textContent).toContain(
            'You are the only owner, so you cannot lower your role or leave.'
        )

        await act(async () => root.unmount())
        server.membersHeld = null
        server.membersError = refusal(400, 'unavailable', 'The member list is unavailable.')
        queries = createQueryClient()
        root = createRoot(container)
        await render()
        await settle()
        expect(button('Leave organization')?.disabled).toBe(false)

        await act(async () => button('Leave organization')?.click())
        await settle()
        expect(dialog()?.textContent).toContain('Leave Acme?')

        server.membersError = null
        server.members = [owner]
        await act(async () => queries.invalidateQueries({ queryKey: ['members', 'o-1', 'u-1'] }))
        await settle()
        expect(dialog()).toBeNull()
        expect(button('Leave organization')?.disabled).toBe(true)
    })

    it('says what an owner loses by lowering their own role', async () => {
        server.members = [owner, { ...admin, role: 'owner' }, member]
        await render()
        await act(async () => memberAction('alice@acme.test', 'Change role for Alice')?.click())
        await settle()

        expect(dialog()?.textContent).toContain(
            'Now Alice is an owner and can manage the organization, its members and its connections. Only an owner can change another owner.'
        )
        expect(dialog()?.textContent).toContain(
            'As an owner, this person can manage the organization, its members and its connections. Only an owner can change another owner.'
        )
        await choose('New role', 'admin')
        await settle()
        expect(dialog()?.textContent).toContain(
            'You will no longer be able to change or remove another owner. Only an owner can make you an owner again.'
        )
        expect(dialog()?.textContent).not.toContain('this page closes')

        await choose('New role', 'member')
        await settle()
        expect(dialog()?.textContent).toContain(
            'You will no longer be able to manage the organization, its members or its connections or change another owner, and this page closes for you. Only an owner can make you an owner again.'
        )
        expect(dialog()?.textContent).toContain(
            'As a member, this person can create projects but cannot manage the organization or its members.'
        )
        await inDialog('Cancel')
    })

    it('says an admin loses the page when lowering their own role', async () => {
        server.userId = 'u-2'
        server.members = [owner, admin, member]
        await render()
        await act(async () => memberAction('bob@acme.test', 'Change role for Bob')?.click())
        await settle()

        expect(dialogButton('Change role')?.disabled).toBe(true)
        await choose('New role', 'member')
        await settle()
        expect(dialogButton('Change role')?.disabled).toBe(false)
        expect(dialog()?.textContent).toContain(
            'You will no longer be able to manage the organization, its members or its connections, and this page closes for you. Only an owner or admin can give your role back.'
        )
        await inDialog('Change role')
        expect(dialog()).toBeNull()
        expect(container.textContent).toContain(
            'Your role in this organization no longer allows this page (it needs org.manage).'
        )
    })

    it('offers the Passkeys page when a role change needs a passkey the person does not have', async () => {
        server.updateRefusal = refusal(
            403,
            'auth.passkey_required',
            'Making someone an admin needs a passkey confirmation from the last 5 minutes, and you have no passkey yet. Add one on the Passkeys page of the dashboard (/account/passkeys), then confirm with it and send the request again.'
        )
        await render()
        await act(async () => memberAction('carol@acme.test', 'Change role for Carol')?.click())
        await settle()
        await choose('New role', 'admin')
        await settle()
        await inDialog('Change role')

        expect(dialog()?.querySelector('a[href="/account/passkeys"]')).not.toBeNull()
        expect(dialogButton('Confirm with your passkey')).toBeUndefined()
    })

    it('shows a stored role that names no role from here as stored', async () => {
        server.members = [owner, admin, { ...member, role: 'auditor' }]
        await render()
        await act(async () => memberAction('carol@acme.test', 'Change role for Carol')?.click())
        await settle()

        expect(dialog()?.textContent).toContain('Now Carol is auditor.')
        expect(dialog()?.textContent).not.toContain('Now Carol is a member.')
        expect((field('New role') as HTMLSelectElement).value).toBe('member')
        await inDialog('Cancel')
    })

    it('says a role with several names is replaced and still allows confirming', async () => {
        server.members = [owner, admin, { ...member, role: 'admin, auditor' }]
        await render()
        await act(async () => memberAction('carol@acme.test', 'Change role for Carol')?.click())
        await settle()

        expect(dialog()?.textContent).toContain(
            'This replaces every name in their role, including names not offered here.'
        )
        expect((field('New role') as HTMLSelectElement).value).toBe('admin')
        expect(dialogButton('Change role')?.disabled).toBe(false)
    })
})

describe('removing a member and leaving', () => {
    it('keeps a member dialog open while its write is under way', async () => {
        let releaseUpdate = (_response: Response) => {}
        server.updateHeld = new Promise<Response>((resolve) => {
            releaseUpdate = resolve
        })
        await render()
        await act(async () => memberAction('carol@acme.test', 'Change role for Carol')?.click())
        await settle()
        await choose('New role', 'admin')
        await settle()
        await inDialog('Change role')

        const open = dialog() as HTMLDialogElement
        const cancel = new Event('cancel', { bubbles: true, cancelable: true })
        await act(async () => {
            open.dispatchEvent(cancel)
        })
        expect(cancel.defaultPrevented).toBe(true)
        expect(dialog()).not.toBeNull()
        expect(dialogButton('Change role')?.disabled).toBe(true)

        await act(async () =>
            releaseUpdate(
                json(200, {
                    id: 'm-3',
                    userId: 'u-3',
                    organizationId: 'o-1',
                    role: 'admin',
                    createdAt: '2026-12-07T09:00:00.000Z'
                })
            )
        )
        await settle()
        expect(dialog()).toBeNull()

        let releaseRemove = (_response: Response) => {}
        server.removeHeld = new Promise<Response>((resolve) => {
            releaseRemove = resolve
        })
        await act(async () => memberAction('carol@acme.test', 'Remove Carol from the organization')?.click())
        await settle()
        await inDialog('Remove member')

        const remove = dialog() as HTMLDialogElement
        const removeCancel = new Event('cancel', { bubbles: true, cancelable: true })
        await act(async () => {
            remove.dispatchEvent(removeCancel)
        })
        expect(removeCancel.defaultPrevented).toBe(true)
        expect(dialog()).not.toBeNull()

        await act(async () =>
            releaseRemove(
                json(200, {
                    member: {
                        id: 'm-3',
                        userId: 'u-3',
                        organizationId: 'o-1',
                        role: 'admin',
                        createdAt: '2026-12-07T09:00:00.000Z'
                    }
                })
            )
        )
        await settle()
        expect(dialog()).toBeNull()
    })

    it.each([
        ['role', 'Change role for Carol', 'Change role', 'updateHeld'],
        ['removal', 'Remove Carol from the organization', 'Remove member', 'removeHeld']
    ] as const)(
        'keeps the %s dialog through a close by the browser, and says the refusal in it',
        async (kind, asked, confirm, held) => {
            let release = (_response: Response) => {}
            server[held] = new Promise<Response>((resolve) => {
                release = resolve
            })
            await render()
            await act(async () => memberAction('carol@acme.test', asked)?.click())
            await settle()
            if (kind === 'role') await choose('New role', 'admin')
            await settle()
            await inDialog(confirm)

            const key = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
            await act(async () => void document.body.dispatchEvent(key))
            expect(key.defaultPrevented).toBe(true)
            await act(async () => (dialog() as HTMLDialogElement).close())
            await settle()
            expect(dialog()?.open).toBe(true)

            await act(async () => release(json(500, { detail: 'That could not be done.' })))
            await settle()
            expect(dialog()?.textContent).toContain('That could not be done.')
            if (kind === 'role') expect((field('New role') as HTMLSelectElement).value).toBe('admin')
            await inDialog('Cancel')
            expect(dialog()).toBeNull()
        }
    )

    it('closes a dialog with a write under way when the page stops', async () => {
        server.updateHeld = new Promise<Response>(() => {})
        await render()
        await act(async () => memberAction('carol@acme.test', 'Change role for Carol')?.click())
        await settle()
        await choose('New role', 'admin')
        await settle()
        await inDialog('Change role')

        server.working = 'o-2'
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()

        expect(dialog()).toBeNull()
    })

    it('says what is lost before removing, then removes the row and moves the keyboard', async () => {
        await render()
        await act(async () => memberAction('carol@acme.test', 'Remove Carol from the organization')?.click())
        await settle()

        expect(dialog()?.textContent).toContain('Remove Carol from Acme?')
        expect(dialog()?.textContent).toContain('Carol leaves Acme at once.')
        expect(dialog()?.textContent).toContain(
            'Their project roles in Acme are taken away at once. A new invitation does not bring them back.'
        )

        await inDialog('Remove member')

        expect(
            server.requests.find((request) => request.url === '/api/auth/organization/remove-member')
        ).toMatchObject({
            method: 'POST',
            headers: expect.objectContaining({
                'x-grant-organization': 'o-1',
                'x-grant-viewer': 'u-1'
            }),
            body: { organizationId: 'o-1', memberIdOrEmail: 'm-3' }
        })
        expect(memberRow('carol@acme.test')).toBeUndefined()
        expect(container.textContent).toContain('Carol was removed from Acme.')
        expect(dialog()).toBeNull()
        expect(document.activeElement?.getAttribute('aria-label')).toBe('Change role for Bob')
    })

    it('says a refusal and keeps the member and the dialog', async () => {
        server.removeRefusal = {
            status: 400,
            body: {
                code: 'YOU_CANNOT_REMOVE_THE_ONLY_OWNER',
                message: 'The last owner cannot be removed.'
            }
        }
        await render()
        await act(async () => memberAction('carol@acme.test', 'Remove Carol from the organization')?.click())
        await settle()
        await inDialog('Remove member')

        expect(dialog()?.textContent).toContain('The last owner cannot be removed.')
        expect(memberRow('carol@acme.test')).toBeDefined()
        await inDialog('Cancel')
        expect(dialog()).toBeNull()
    })

    it('leaves the organization, forgets its page and goes to Organizations, even when the answer is late', async () => {
        server.members = [owner, { ...admin, role: 'owner' }, member]
        server.leaveHeld = new Promise<Response>((resolve) => {
            setTimeout(() => resolve(json(200, {})), 15)
        })
        const router = await render()
        await act(async () => button('Leave organization')?.click())
        await settle()

        expect(dialog()?.textContent).toContain('Leave Acme?')
        expect(dialog()?.textContent).toContain('You leave Acme at once.')
        expect(dialog()?.textContent).toContain(
            'Your project roles in Acme are taken away at once. A new invitation does not bring them back.'
        )
        server.meDelay = 15

        await inDialog('Leave')

        expect(
            server.requests.find((request) => request.url === '/api/auth/organization/leave')
        ).toMatchObject({ body: { organizationId: 'o-1' } })
        expect(router.state.location.pathname).toBe('/organizations')
        expect(server.organizations).toEqual([])
        expect(queries.getQueryData(['members', 'o-1', 'u-1'])).toBeUndefined()
    })

    it('says a refusal and does not leave the organization', async () => {
        server.members = [owner, { ...admin, role: 'owner' }, member]
        const router = await render()
        server.leaveRefusal = {
            status: 400,
            body: {
                code: 'YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER',
                message: 'You cannot leave the organization as the only owner.'
            }
        }
        await act(async () => button('Leave organization')?.click())
        await settle()
        await inDialog('Leave')

        expect(dialog()?.textContent).toContain('You cannot leave the organization as the only owner.')
        expect(dialog()?.textContent).toContain(
            'You are the only owner, so you cannot lower your role or leave. Make someone else an owner first.'
        )
        expect(router.state.location.pathname).toBe('/members')
        await inDialog('Cancel')
        expect(dialog()).toBeNull()
    })
})

describe('the members page in Thai', () => {
    it('says its words and keeps a member-list refusal', async () => {
        await chooseLocale('th')
        server.invitations = [openInvite]
        server.membersError = refusal(403, 'auth.forbidden', 'Members down.')

        await render('/members')

        expect(container.querySelector('h1')?.textContent).toBe('สมาชิก')
        expect(container.textContent).toContain('คำเชิญที่รอตอบรับ')
        expect(container.textContent).toContain('สมาชิก')
        expect(container.textContent).toContain('Members down.')
    })

    // The page's own sentence for a value the server says nothing of is Thai already.
    it('marks no English on what the page says of a value itself', async () => {
        const errors = [{ pointer: '/email', code: 'invalid_format' }]
        server.inviteRefusal = { status: 422, body: { code: 'validation.failed', detail: 'No.', errors } }
        await render()
        await type('Email', 'not-an-email')
        await submit()
        await act(() => chooseLocale('th'))
        await settle()

        const faults = [...container.querySelectorAll('.fault')]
        expect(faults.map((each) => each.textContent).join()).toContain('ตรวจ')
        expect(faults.flatMap((each) => [...each.querySelectorAll('[lang="en"]')])).toEqual([])
    })

    it('says a role change, a removal and leaving in Thai', async () => {
        await chooseLocale('th')
        server.members = [owner, { ...admin, role: 'owner' }, member]
        await render()
        const openRole = async (email: string, name: string) => {
            const found = [...(memberRow(email)?.querySelectorAll('button') ?? [])].find(
                (each) => each.getAttribute('aria-label') === `เปลี่ยนบทบาท ของ ${name}`
            )
            expect(found).toBeDefined()
            await act(async () => found?.click())
            await settle()
        }

        await openRole('alice@acme.test', 'Alice')
        expect(dialog()?.textContent).toContain(
            'ตอนนี้ Alice เป็นเจ้าของ และจัดการองค์กร สมาชิก และ Connections ขององค์กรได้ เฉพาะเจ้าของเท่านั้นที่เปลี่ยนบทบาทของเจ้าของได้'
        )
        await inDialog('ยกเลิก')

        const change = [...(memberRow('carol@acme.test')?.querySelectorAll('button') ?? [])].find(
            (each) => each.getAttribute('aria-label') === 'เปลี่ยนบทบาท ของ Carol'
        )
        expect(change).toBeDefined()
        await act(async () => change?.click())
        await settle()

        expect(dialog()?.textContent).toContain('เปลี่ยนบทบาท ของ Carol')
        expect(dialog()?.textContent).toContain('ตอนนี้ Carol เป็นสมาชิก')
        expect(dialog()?.textContent).toContain('บทบาทใหม่')
        await choose('บทบาทใหม่', 'owner')
        await settle()
        expect(dialog()?.textContent).toContain(
            'เมื่อเป็นเจ้าของ คนนี้จัดการองค์กร สมาชิก และ Connections ขององค์กรได้ เฉพาะเจ้าของเท่านั้นที่เปลี่ยนบทบาทของเจ้าของได้'
        )
        expect(dialog()?.textContent).toContain(
            'การให้ใครเป็นเจ้าของหรือผู้ดูแลต้องยืนยันด้วย Passkey ภายใน 5 นาทีที่ผ่านมา'
        )
        await inDialog('ยกเลิก')

        const remove = [...(memberRow('carol@acme.test')?.querySelectorAll('button') ?? [])].find(
            (each) => each.getAttribute('aria-label') === 'นำออก Carol จากองค์กร'
        )
        expect(remove).toBeDefined()
        await act(async () => remove?.click())
        await settle()
        expect(dialog()?.textContent).toContain('นำ Carol ออกจาก Acme หรือไม่?')
        expect(dialog()?.textContent).toContain('บทบาทโปรเจกต์ของคนนี้ใน Acme ถูกถอดออกทันที')
        expect(dialog()?.textContent).toContain('คำเชิญใหม่จะไม่คืนบทบาทเหล่านั้นให้')
        await inDialog('ยกเลิก')

        await act(async () => button('ออกจากองค์กร')?.click())
        await settle()
        expect(dialog()?.textContent).toContain('ออกจาก Acme หรือไม่?')
        expect(dialog()?.textContent).toContain('คำเชิญใหม่จะไม่คืนบทบาทเหล่านั้นให้')
        await inDialog('ยกเลิก')
    })

    it('says the only owner and leaving help in Thai', async () => {
        await chooseLocale('th')
        server.members = [owner]
        await render()

        expect(container.textContent).toContain(
            'คุณเป็นเจ้าของคนเดียว จึงลดบทบาทของตัวเองหรือออกจากองค์กรไม่ได้ ให้คนอื่นเป็นเจ้าของก่อน'
        )
        expect(container.textContent).toContain('คุณจะไม่เห็นองค์กรนี้และโปรเจกต์ในองค์กรอีก')
    })

    it('re-translates a clipboard refusal after a language switch', async () => {
        await chooseLocale('en', false)
        await render()
        await type('Email', 'copy@acme.test')
        await submit()

        vi.stubGlobal('navigator', { ...navigator, clipboard: undefined })
        await press('Copy')
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('copy it yourself')

        await chooseLocale('th')
        await settle()
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('คัดลอกเอง')
    })
})
