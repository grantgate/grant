// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Who may use a connection, on its page: what members read, what owners and admins set, what they are told
// before a limit stops something published, and the passkey asked for to allow more.

import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionStops, ConnectionView } from '../api.ts'
import { chooseLocale } from '../i18n.ts'
import {
    alert,
    button,
    connectionAt,
    container,
    press,
    queries,
    render,
    scriptedPages,
    sent,
    server,
    settle,
    type
} from './project-pages.fixtures.tsx'

const passkey = vi.hoisted(() => ({ signIn: vi.fn(async () => {}) }))
vi.mock('../passkey.ts', () => ({ signInWithPasskey: passkey.signIn }))

scriptedPages()

const PROJECTS = [
    { id: 'p-1', slug: 'web', name: 'Web' },
    { id: 'p-2', slug: 'api', name: 'API' },
    { id: 'p-3', slug: 'old', name: 'Old', archived: true },
    { id: 'p-4', slug: 'gone', name: 'Gone', archived: true }
]

beforeEach(() => {
    passkey.signIn.mockClear()
})

afterEach(async () => {
    vi.unstubAllGlobals()
    await chooseLocale('en', false)
})

const limited: Partial<ConnectionView> = { everyProject: false, projectIds: ['p-1'] }

async function open(connection: Partial<ConnectionView> = {}, manages = true) {
    if (manages) server.permissions = [...server.permissions, 'org.connections.manage']
    server.projects = structuredClone(PROJECTS)
    server.passkey = true
    server.connections = [connectionAt({ projectIds: manages ? null : undefined, ...connection })]
    await render('/connections/c-1')
}

const section = () =>
    [...container.querySelectorAll('section')].find(
        (each) => each.querySelector('h2')?.textContent === 'Who may use it'
    ) as HTMLElement

/** The radio or tick under a label. */
const box = (label: string) =>
    [...section().querySelectorAll('label.check')]
        .find((each) => each.textContent === label)
        ?.querySelector('input') as HTMLInputElement

const projectsShown = () => [...section().querySelectorAll('li label.check')].map((each) => each.textContent)

async function click(target: HTMLElement) {
    await act(async () => target.click())
    await settle()
}

const writes = () => sent('PATCH', '/connections/c-1').map((request) => request.body)
const save = () => press('Save who may use it')

const STOPS: ConnectionStops = {
    projects: [
        {
            id: 'p-1',
            slug: 'web',
            name: 'Web',
            uses: [
                { kind: 'action', id: 'deploy', environments: ['staging', 'qa'] },
                { kind: 'channel', id: 'team' },
                { kind: 'input', id: 'deploy', input: 'branch' },
                { kind: 'health', id: 'production' },
                { kind: 'source', id: 'repo' }
            ]
        }
    ],
    unread: 2,
    keptSecretProjects: 1
}

const refuses = (status: number, body: Record<string, unknown>) => {
    server.connectionProblem = { status, body }
}
const stops = (confirm: string, told: ConnectionStops = STOPS) =>
    refuses(409, {
        code: 'connection.limits_stop_uses',
        title: 'Projects would stop using it',
        detail: 'Nothing was saved.',
        stops: told,
        confirm
    })

describe('who may use a connection', () => {
    it('is read by a member without names or controls', async () => {
        await open({ everyProject: false, protectedOnly: true }, false)

        expect(section().textContent).toContain('Only projects that an owner or admin chose may use it.')
        expect(section().textContent).toContain('Actions are sent through it only to protected environments.')
        expect(section().querySelector('input, button')).toBeNull()
        expect(sent('GET', '/projects?limit=200')).toEqual([])
    })

    it('says to a member that every project and environment may use one without limits', async () => {
        await open({}, false)

        expect(section().textContent).toContain('Every project of the organization may use it.')
        expect(section().textContent).toContain('Actions may be sent through it to any environment.')
    })

    it('is marked in the list where it is limited', async () => {
        server.connections = [
            connectionAt({ everyProject: false, protectedOnly: true }),
            connectionAt({ id: 'c-2', name: 'Open one' })
        ]
        await render('/connections')

        const [first, second] = [...container.querySelectorAll('tbody tr')]
        expect(first?.textContent).toContain('Some projects only · Protected environments only')
        expect(second?.textContent).not.toContain('only')
    })

    it('saves only the limits, from the version read, and says so', async () => {
        await open()
        expect(box('Every project').checked).toBe(true)
        expect(sent('GET', '/projects?limit=200')).toEqual([])

        // Nothing chosen, nothing sent.
        await save()
        expect(writes()).toEqual([])

        await click(box('Only chosen projects'))
        expect(section().textContent).toContain('No project is ticked, so no project may use it.')
        await click(box('Web web'))
        expect(section().textContent).toContain('1 project ticked')
        await save()

        expect(writes()).toEqual([{ rowVersion: 1, projectIds: ['p-1'] }])
        expect(section().querySelector('[role="status"]:not(.sr-only)')?.textContent).toBe(
            'Saved who may use it.'
        )

        await click(box('Send only to protected environments'))
        expect(section().textContent).not.toContain('Saved who may use it.')
        await save()

        expect(writes()[1]).toEqual({ rowVersion: 2, protectedOnly: true })
    })

    it('keeps the ticks while every project is chosen', async () => {
        await open(limited)
        expect(box('Web web').checked).toBe(true)

        await click(box('Every project'))
        expect(projectsShown()).toEqual([])
        await click(box('Only chosen projects'))

        expect(box('Web web').checked).toBe(true)
        await save()
        expect(writes()).toEqual([])
    })

    it('shows an archived project only where it is listed, marked, so that it can be taken off', async () => {
        await open({ everyProject: false, projectIds: ['p-1', 'p-3', 'p-9'] })

        // One that is listed and not among the projects is shown by its id.
        expect(projectsShown()).toEqual(['API api', 'Old old (archived)', 'p-9 p-9', 'Web web'])
        await click(box('Old old (archived)'))
        // It stays in view until saved, to tick again.
        expect(box('Old old (archived)').checked).toBe(false)
        await save()

        expect(writes()).toEqual([{ rowVersion: 1, projectIds: ['p-1', 'p-9'] }])
        expect(projectsShown()).not.toContain('Old old (archived)')
    })

    it('searches a long list, says how many are shown, and keeps what is ticked out of sight', async () => {
        const many = Array.from({ length: 9 }, (_, at) => ({
            id: `p-${at}`,
            slug: `service-${at}`,
            name: `Service ${at}`
        }))
        server.permissions = [...server.permissions, 'org.connections.manage']
        server.projects = many
        server.connections = [connectionAt({ everyProject: false, projectIds: ['p-1'] })]
        await render('/connections/c-1')

        const find = section().querySelector('input[type="search"]') as HTMLInputElement
        await type(find, 'ICE-7')

        expect(projectsShown()).toEqual(['Service 7 service-7'])
        expect(section().querySelector('[role="status"].sr-only')?.textContent).toBe('1 project shown')
        await click(box('Service 7 service-7'))
        await save()

        expect(writes()).toEqual([{ rowVersion: 1, projectIds: ['p-1', 'p-7'] }])
    })

    it('says what would stop, starting on Cancel, and saves with a yes to exactly that', async () => {
        await open()
        await click(box('Only chosen projects'))
        stops('code-1')
        await save()

        const dialog = container.querySelector('dialog') as HTMLDialogElement
        expect(dialog.textContent).toContain('Stop what projects have published?')
        expect(dialog.querySelector('a')?.getAttribute('href')).toContain('/projects/web')
        expect(dialog.querySelector('a')?.getAttribute('target')).toBe('_blank')
        for (const said of [
            'Action deploy · no longer sent for staging, qa',
            'Channel team',
            'Options of branch in action deploy',
            'Health check of production',
            'Release source repo',
            '2 more projects use this connection and were not looked into.',
            '1 project keeps secrets for it that would be sent nowhere.'
        ]) {
            expect(dialog.textContent).toContain(said)
        }
        expect(document.activeElement).toBe(button('Cancel'))
        expect(section().textContent).not.toContain('Saved')

        await press('Cancel')
        expect(container.querySelector('dialog')).toBeNull()
        expect(box('Only chosen projects').checked).toBe(true)

        stops('code-1')
        await save()
        await press('Save anyway')

        expect(writes().at(-1)).toEqual({ rowVersion: 1, projectIds: [], confirmStoppedUses: 'code-1' })
        expect(container.querySelector('dialog')).toBeNull()
        expect(section().textContent).toContain('Saved who may use it.')
        expect(document.activeElement).toBe(button('Save who may use it'))
    })

    it('tells again when what would stop has changed, starting on Cancel again', async () => {
        await open()
        await click(box('Only chosen projects'))
        stops('code-1')
        await save()
        stops('code-2', { projects: [], unread: 1, keptSecretProjects: 0 })
        await press('Save anyway')

        const dialog = container.querySelector('dialog') as HTMLDialogElement
        expect(dialog.querySelector('[role="status"]')?.textContent).toBe(
            'What would stop has changed since you were told. Read it again.'
        )
        expect(dialog.textContent).toContain('1 more project uses this connection')
        expect(dialog.textContent).not.toContain('Once saved, these no longer go through')
        expect(document.activeElement).toBe(button('Cancel'))
        await press('Save anyway')
        expect(writes().at(-1)).toMatchObject({ confirmStoppedUses: 'code-2' })
    })

    const stepUp = () =>
        refuses(403, {
            code: 'auth.step_up_required',
            title: 'Confirm with your passkey',
            detail: 'Loosening who may use a connection needs a passkey confirmation.'
        })

    it('asks for a passkey to allow more, then sends the same change again', async () => {
        await open(limited)
        await click(box('Every project'))
        stepUp()
        await save()

        expect(alert()).toContain('Confirm with your passkey')
        await press('Confirm with your passkey')

        expect(passkey.signIn).toHaveBeenCalledOnce()
        expect(writes()).toEqual([
            { rowVersion: 1, projectIds: null },
            { rowVersion: 1, projectIds: null }
        ])
        expect(section().textContent).toContain('Saved who may use it.')
    })

    it('keeps the yes given where the passkey is asked for after it', async () => {
        await open(limited)
        await click(box('Web web'))
        await click(box('API api'))
        stops('code-1')
        await save()
        stepUp()
        await press('Save anyway')
        await press('Confirm with your passkey')

        expect(writes().at(-1)).toEqual({ rowVersion: 1, projectIds: ['p-2'], confirmStoppedUses: 'code-1' })
    })

    const refetch = async () => {
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['connection'] })
        })
        await settle()
    }

    it('keeps what was chosen when someone else changes the limits, and saving is refused', async () => {
        await open(limited)
        await click(box('API api'))
        server.connections[0] = connectionAt({ everyProject: true, projectIds: null, rowVersion: 2 })
        await refetch()

        expect(section().textContent).toContain('Someone else changed who may use it')
        expect(box('API api').checked).toBe(true)
        await save()

        expect(writes()).toEqual([{ rowVersion: 1, projectIds: ['p-1', 'p-2'] }])
        expect(alert()).toContain('Someone changed this connection after you opened it')
        expect(section().textContent).toContain('Reload the page to see the change, then make yours again.')
    })

    it('shows what is stored now where nothing was chosen here', async () => {
        await open(limited)
        server.connections[0] = connectionAt({ everyProject: true, projectIds: null, rowVersion: 2 })
        await refetch()

        expect(box('Every project').checked).toBe(true)
        expect(section().textContent).not.toContain('Someone else changed')
    })

    it('saves over a write that left the limits alone', async () => {
        await open(limited)
        await click(box('API api'))
        server.connections[0] = connectionAt({ ...limited, name: 'Renamed', rowVersion: 2 })
        await refetch()

        expect(section().textContent).not.toContain('Someone else changed')
        await save()
        expect(writes()).toEqual([{ rowVersion: 2, projectIds: ['p-1', 'p-2'] }])
    })

    it('leaves the settings form able to save after the limits were saved', async () => {
        server.connectorKinds = [
            {
                kind: 'github',
                name: 'GitHub',
                version: '0.0.0',
                capabilities: ['executor'],
                executorKinds: [],
                connection: { fields: [], secrets: [], setup: { kind: 'form' } }
            }
        ]
        await open()
        await click(box('Send only to protected environments'))
        await save()
        await press('Save')

        expect(writes().at(-1)).toMatchObject({ rowVersion: 2, name: 'GitHub (acme)' })
        expect(container.textContent).not.toContain('Someone else changed')
        expect(alert()).toBe('')
    })

    it('asks before leaving with limits not saved', async () => {
        const asks = vi.fn(() => false)
        vi.stubGlobal('confirm', asks)
        await open()
        await click(box('Send only to protected environments'))

        const all = [...container.querySelectorAll('a')].find(
            (each) => each.textContent === 'All connections'
        )
        await click(all as HTMLAnchorElement)

        expect(asks).toHaveBeenCalledWith(
            'Leave this page? Changes to who may use this connection are not saved.'
        )
        expect(box('Send only to protected environments').checked).toBe(true)
    })

    it('asks nothing on the way out of a connection that was deleted', async () => {
        const asks = vi.fn(() => false)
        vi.stubGlobal('confirm', asks)
        await open()
        await click(box('Send only to protected environments'))
        await press('Delete…')
        await press('Delete GitHub (acme) and its secrets')

        expect(sent('DELETE', '/connections/c-1')).toHaveLength(1)
        expect(asks).not.toHaveBeenCalled()
    })

    it('says it in Thai', async () => {
        await chooseLocale('th', false)
        server.connections = [connectionAt({ everyProject: false })]
        await render('/connections/c-1')

        expect(container.textContent).toContain('ใครใช้ได้บ้าง')
        expect(container.textContent).toContain('ใช้ได้เฉพาะโปรเจกต์ที่เจ้าของหรือผู้ดูแลเลือกไว้')
    })
})
