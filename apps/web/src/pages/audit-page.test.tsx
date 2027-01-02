// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The Audit page: its rows, sentences, links, states, paging and who sees it in the menu.
import { onlineManager } from '@tanstack/react-query'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AuditItem } from '../api.ts'
import { chooseLocale } from '../i18n.ts'
import { dayInstant } from './audit-search.ts'
import {
    button,
    container,
    press,
    queries,
    render,
    scriptedPages,
    server,
    settle
} from './project-pages.fixtures.tsx'
import { timeText } from './shown.ts'

scriptedPages()

const item = (over: Partial<AuditItem> = {}): AuditItem => ({
    id: 'a-1',
    at: '2026-12-20T09:00:00.000Z',
    action: 'project.created',
    actor: { type: 'user', id: 'u-alex', name: 'Alex' },
    subject: { type: 'project', id: 'p-1', name: 'Web' },
    project: { id: 'p-1', slug: 'web', name: 'Web' },
    ip: '203.0.113.4',
    userAgent: 'Mozilla/5.0 (X11)',
    payload: {},
    ...over
})

const text = () => container.textContent ?? ''
const rows = () => [...container.querySelectorAll('tbody tr')]

beforeEach(async () => {
    await chooseLocale('en', false)
})

afterEach(async () => {
    onlineManager.setOnline(true)
    await settle()
})

describe('the Audit page', () => {
    it('lists each action as a sentence, newest first, with time and links', async () => {
        server.permissions = ['audit.read']
        server.audit = [
            item(),
            item({
                id: 'a-2',
                at: '2026-12-19T09:00:00.000Z',
                action: 'config.revision.published',
                subject: { type: 'config_revision', id: 'rev-1', name: '#4' },
                payload: { number: 4 }
            }),
            item({
                id: 'a-3',
                at: '2026-12-18T09:00:00.000Z',
                action: 'run.started',
                subject: { type: 'run', id: 'run-1', name: '#12' },
                payload: { number: 12 }
            }),
            item({
                id: 'a-4',
                at: '2026-12-17T09:00:00.000Z',
                action: 'release.announced',
                actor: { type: 'token', id: 't-1', name: 'deploy bot' },
                subject: { type: 'release', id: 'rel-1', name: 'v1.2.3' },
                payload: { tag: 'v1.2.3', source: 'api' }
            })
        ]

        await render('/audit')
        await settle()

        expect(container.querySelector('h1')?.textContent).toBe('Audit')
        expect(rows()).toHaveLength(4)
        expect(text()).toContain('Alex created the project Web')
        expect(text()).toContain('Alex published revision #4')
        expect(text()).toContain('Alex started Run #12')
        expect(text()).toContain('CI token “deploy bot” announced v1.2.3')

        const links = [...container.querySelectorAll('tbody a')].map((each) => each.getAttribute('href'))
        expect(links).toContain('/projects/web')
        expect(links).toContain('/projects/web/runs/12')
        expect(links).toContain('/projects/web/releases/rel-1')
        expect(container.querySelector('time')?.getAttribute('datetime')).toBe('2026-12-20T09:00:00.000Z')
    })

    it('shows one project alone to a project reader', async () => {
        server.permissions = []
        server.projectPermissions = ['audit.read']
        server.audit = [item()]

        await render('/projects/web/audit')
        await settle()

        expect(container.querySelector('h1')?.textContent).toBe('Audit of Web')
        expect(server.requests.some((request) => request.url.includes('/api/v1/audit?'))).toBe(true)
        expect(server.requests.find((request) => request.url.includes('/api/v1/audit?'))?.url).toContain(
            'project=web'
        )
        expect(text()).toContain('Alex created the project Web')
        expect(container.querySelectorAll('thead th').length).toBe(3)
    })

    it('opens the details below a row and closes them again', async () => {
        server.permissions = ['audit.read']
        server.audit = [
            item({
                action: 'config.revision.changes_requested',
                subject: { type: 'config_revision', id: 'rev-1', name: '#4' },
                ip: '203.0.113.4',
                userAgent: 'Mozilla/5.0 (X11)',
                payload: {
                    reason: 'Please fix the release type',
                    summary: { added: 1, removed: 2, changed: 3, touchesProtected: true }
                }
            }),
            item({ id: 'a-2', action: 'run.started', subject: { type: 'run', id: 'run-1', name: '#12' } })
        ]

        await render('/audit')
        await settle()

        // Each Details button says which of the rows it opens, not merely "Details".
        expect(
            [...container.querySelectorAll('tbody button')]
                .filter((each) => each.textContent === 'Details')
                .map((each) => each.getAttribute('aria-describedby'))
        ).toEqual(['audit-sentence-a-1', 'audit-sentence-a-2'])

        const details = button('Details') as HTMLButtonElement
        expect(details.getAttribute('aria-expanded')).toBe('false')
        await press('Details')

        expect(details.getAttribute('aria-expanded')).toBe('true')
        expect(document.getElementById(details.getAttribute('aria-controls') ?? '')).not.toBeNull()
        expect(
            document.getElementById(details.getAttribute('aria-describedby') ?? '')?.textContent
        ).toContain('Alex asked for changes to revision #4')
        expect(text()).toContain('203.0.113.4')
        expect(text()).toContain('Mozilla/5.0 (X11)')
        expect(text()).toContain(timeText('2026-12-20T09:00:00.000Z'))
        expect(text()).toContain('Please fix the release type')
        expect(text()).toContain('Change summary')
        expect(text()).toContain('1 added · 2 removed · 3 changed · touches a protected environment')
        expect(text()).toContain('user:u-alex')
        expect(text()).toContain('config_revision:rev-1')

        await press('Details')

        expect(details.getAttribute('aria-expanded')).toBe('false')
        expect(document.getElementById(details.getAttribute('aria-controls') ?? '')).toBeNull()
    })

    it('says nothing of a reason that was left empty', async () => {
        server.permissions = ['audit.read']
        server.audit = [item({ payload: { reason: '', kind: 'github' } })]

        await render('/audit')
        await settle()
        await press('Details')

        const labels = [...container.querySelectorAll('dt')].map((each) => each.textContent)
        expect(labels).toContain('Kind')
        expect(labels.filter((each) => /reason/i.test(each ?? ''))).toEqual([])
    })

    it('names what a test card’s entry keeps, and says in words what became of it', async () => {
        server.permissions = ['audit.read']
        const where = { connection: 'c-1', mode: 'webhook', target: 'ROOM_HOOK' }
        server.audit = [
            item({
                action: 'channel.tested',
                subject: { type: 'channel', id: 'releases' },
                payload: { outcome: 'unknown', ...where }
            })
        ]

        await render('/audit')
        await settle()
        await press('Details')

        const read = (tag: string) => [...container.querySelectorAll(tag)].map((each) => each.textContent)
        expect(read('dt')).toEqual(expect.arrayContaining(['Outcome', 'Connection id', 'Mode', 'Target']))
        expect(read('dd')).toEqual(
            expect.arrayContaining(['not known whether the card arrived', 'c-1', 'webhook', 'ROOM_HOOK'])
        )
    })

    it('leaves the two caller fields out for a project reader', async () => {
        server.permissions = []
        server.projectPermissions = ['audit.read']
        server.audit = [item()]

        await render('/projects/web/audit')
        await settle()
        await press('Details')

        expect(text()).toContain('user:u-alex')
        expect(text()).not.toContain('Address')
        expect(text()).not.toContain('Browser')
    })

    it('says a gone name in the details, with its id beside it', async () => {
        server.permissions = ['audit.read']
        server.audit = [
            item({
                action: 'connection.deleted',
                actor: { type: 'user', id: 'u-gone', name: null },
                subject: { type: 'connection', id: 'c-1' },
                project: null,
                payload: { name: 'Old GitHub' }
            })
        ]

        await render('/audit')
        await settle()
        await press('Details')

        expect(text()).toContain('a deleted connection “Old GitHub”')
        expect(text()).toContain('connection:c-1')
        expect(text()).toContain('someone who is no longer here')
        expect(text()).toContain('user:u-gone')
    })

    it('shows roles, scopes and the names of secrets as labelled values', async () => {
        server.permissions = ['audit.read']
        server.audit = [
            item({
                action: 'project.role.changed',
                subject: { type: 'user', id: 'u-sam', name: 'Sam' },
                payload: {
                    before: ['viewer'],
                    after: ['builder', 'approver'],
                    expiresAt: '2027-01-01T00:00:00Z'
                }
            }),
            item({
                id: 'a-2',
                action: 'connection.updated',
                subject: { type: 'connection', id: 'c-1', name: 'GitHub' },
                project: null,
                payload: {
                    kind: 'github',
                    secretsWritten: ['PRIVATE_KEY'],
                    secretsRemoved: ['OLD_KEY']
                }
            })
        ]

        await render('/audit')
        await settle()

        const buttons = [...container.querySelectorAll('button')].filter(
            (each) => each.textContent === 'Details'
        )
        await act(async () => (buttons[0] as HTMLButtonElement).click())
        await settle()

        expect(text()).toContain('Roles before')
        expect(text()).toContain('Viewer')
        expect(text()).toContain('Roles after')
        expect(text()).toContain('Builder and Approver')
        expect(text()).toContain('Expires at')

        await act(async () => (buttons[1] as HTMLButtonElement).click())
        await settle()

        expect(text()).toContain('Secrets written')
        expect(text()).toContain('PRIVATE_KEY')
        expect(text()).toContain('Secrets removed')
        expect(text()).toContain('OLD_KEY')
    })

    it('says which limits of a connection changed, from and to', async () => {
        server.permissions = ['audit.read']
        server.audit = [
            item({
                action: 'connection.limited',
                subject: { type: 'connection', id: 'c-1', name: 'Deploy API' },
                project: null,
                payload: {
                    name: 'Deploy API',
                    projects: { before: null, after: [{ id: 'p-web', slug: 'web' }, { id: 'p-gone' }] },
                    protectedOnly: { before: false, after: true }
                }
            })
        ]

        await render('/audit')
        await settle()

        expect(text()).toContain('Alex changed who may use')
        expect(text()).toContain('Deploy API')
        await press('Details')
        expect(text()).toContain('Projects that may use it')
        expect(text()).toContain('every project changed to web and p-gone')
        expect(text()).toContain('Protected environments only')
        expect(text()).toContain('off changed to on')
    })

    it('says when a role change left no roles, in a sentence of its own', async () => {
        server.permissions = ['audit.read']
        server.audit = [
            item({
                action: 'project.role.changed',
                subject: { type: 'user', id: 'u-sam', name: 'Sam' },
                payload: { before: ['builder'], after: [] }
            })
        ]

        await render('/audit')
        await settle()

        expect(text()).toContain('Alex took every role from Sam')
        expect(text()).not.toContain('Alex changed the roles of Sam to')
    })

    it('says a member leaving by themselves, a member removed, and a role changed', async () => {
        server.permissions = ['audit.read']
        server.audit = [
            item({
                action: 'org.member.removed',
                actor: { type: 'user', id: 'u-sam', name: 'Sam' },
                subject: { type: 'user', id: 'u-sam', name: 'Sam' },
                project: null,
                payload: { role: 'member' }
            }),
            item({
                id: 'a-2',
                action: 'org.member.removed',
                subject: { type: 'user', id: 'u-sam', name: 'Sam' },
                project: null,
                payload: { role: 'member' }
            }),
            item({
                id: 'a-3',
                action: 'org.member.role_changed',
                subject: { type: 'user', id: 'u-sam', name: 'Sam' },
                project: null,
                payload: { before: 'admin,owner', after: 'member' }
            })
        ]

        await render('/audit')
        await settle()

        expect(text()).toContain('Sam left the organization')
        expect(text()).toContain('Alex removed Sam from the organization')
        expect(text()).toContain('Alex changed the organization role of Sam from Admin and Owner to Member')
    })

    it('shows what it does not know of a payload as JSON', async () => {
        server.permissions = ['audit.read']
        server.audit = [item({ action: 'run.exploded', payload: { unknownField: { a: 1 } } })]

        await render('/audit')
        await settle()
        await press('Details')

        expect(text()).toContain('unknownField')
        expect(text()).toContain('{"a":1}')
    })

    it('refuses the organization list to a project reader in the server’s words', async () => {
        server.permissions = []
        server.projectPermissions = ['audit.read']
        server.audit = [item()]

        await render('/audit')
        await settle()

        expect(text()).toContain(
            'Name a project where you have audit.read, with ?project=, or ask an owner or admin of the organization to give you audit.read in it.'
        )
    })

    it('shows names that look like markup as text, in the sentence and in the project', async () => {
        server.permissions = ['audit.read']
        server.audit = [
            item({
                actor: { type: 'user', id: 'u-alex', name: 'Alex <b>now</b>' },
                subject: { type: 'project', id: 'p-1', name: 'Web <img src=x onerror=alert(1)>' },
                project: { id: 'p-1', slug: 'web', name: 'Web <img src=x onerror=alert(1)>' }
            }),
            item({
                id: 'a-2',
                action: 'connection.created',
                actor: { type: 'user', id: 'u-alex', name: 'Alex' },
                subject: { type: 'connection', id: 'c-1', name: 'Conn <i>x</i>' },
                project: null,
                payload: { name: 'Conn <i>x</i>' }
            })
        ]

        await render('/audit')
        await settle()

        expect(container.querySelector('tbody b, tbody img, tbody i')).toBeNull()
        expect(text()).toContain('Alex <b>now</b>')
        expect(text()).toContain('Web <img src=x onerror=alert(1)>')
        expect(text()).toContain('the connection “Conn <i>x</i>”')
    })

    it('never leaves an empty place for a name that is gone', async () => {
        server.permissions = ['audit.read']
        server.audit = [
            item({
                id: 'a-1',
                action: 'project.created',
                actor: { type: 'user', id: 'u-gone', name: null }
            }),
            item({
                id: 'a-2',
                action: 'connection.deleted',
                subject: { type: 'connection', id: 'c-1' },
                project: null,
                payload: { name: 'Old GitHub' }
            }),
            item({
                id: 'a-3',
                action: 'connection.deleted',
                subject: { type: 'connection', id: 'c-2' },
                project: null,
                payload: {}
            }),
            item({
                id: 'a-4',
                action: 'project.role.changed',
                subject: { type: 'user', id: 'u-gone' },
                payload: { before: [], after: ['builder'] }
            }),
            item({
                id: 'a-5',
                action: 'project.created',
                actor: { type: 'token', id: 't-gone', name: null }
            })
        ]

        await render('/audit')
        await settle()

        expect(text()).toContain('someone who is no longer here created the project Web')
        expect(text()).toContain('Alex deleted the connection “Old GitHub”')
        expect(text()).toContain('Alex deleted a connection')
        expect(text()).toContain('Alex changed the roles of someone who is no longer here to Builder')
        expect(text()).toContain('a deleted CI token created the project Web')
        expect(text()).not.toContain('“”')
    })

    it('shows an action it does not know by its name in code letters', async () => {
        server.permissions = ['audit.read']
        server.audit = [item({ action: 'run.exploded' })]

        await render('/audit')
        await settle()

        expect(rows()).toHaveLength(1)
        expect(container.querySelector('tbody code')?.textContent).toBe('run.exploded')
    })

    it('shows older entries on asking, and new filters start at the first page', async () => {
        server.permissions = ['audit.read']
        server.audit = [
            item({ id: 'a-1', at: '2026-12-20T09:00:00.000Z' }),
            item({ id: 'a-2', at: '2026-12-19T09:00:00.000Z' }),
            item({ id: 'a-3', at: '2026-12-18T09:00:00.000Z' })
        ]
        server.auditPageSize = 2

        await render('/audit')
        await settle()

        expect(rows()).toHaveLength(2)
        await press('Show older')

        expect(rows()).toHaveLength(3)
        expect(button('Show older')).toBeUndefined()
        const reads = server.requests.filter((request) => request.url.includes('/api/v1/audit?'))
        expect(reads.at(-1)?.url).toContain('cursor=2')
    })

    it('shows loading, then the empty state', async () => {
        server.permissions = ['audit.read']
        server.audit = []
        let release = () => {}
        server.holdAudit = new Promise<void>((resolve) => {
            release = resolve
        })

        await render('/audit')
        await settle()

        expect(container.querySelector('.waits')).not.toBeNull()
        expect(text()).toContain('Loading the audit log…')
        await act(async () => release())
        await settle()

        expect(container.querySelector('.waits')).toBeNull()
        expect(text()).toContain('What people do from now on is listed here')
    })

    it('shows a refusal in its words without offering a retry', async () => {
        server.permissions = []
        await render('/audit')
        await settle()

        expect(text()).toContain('Name a project where you have audit.read')
        expect(button('Try again')).toBeUndefined()
        // Nothing to press: no empty line is left where the buttons go.
        expect([...container.querySelectorAll('p')].filter((each) => !each.textContent)).toEqual([])
    })

    it('shows a failed read with a way to try again', async () => {
        server.permissions = ['audit.read']
        server.audit = [item()]
        server.auditFailures = 10
        await render('/audit')
        await settle()

        expect(text()).toContain('The audit log cannot be read just now.')
        server.auditFailures = 0
        await press('Try again')

        expect(rows()).toHaveLength(1)
    })

    it('shows each organization role of a member action', async () => {
        server.permissions = ['audit.read']
        server.audit = [
            item({
                action: 'org.member.role_changed',
                subject: { type: 'user', id: 'u-sam', name: 'Sam' },
                project: null,
                payload: { before: 'admin,owner', after: 'member' }
            }),
            item({
                id: 'a-2',
                action: 'org.member.removed',
                subject: { type: 'user', id: 'u-sam', name: 'Sam' },
                project: null,
                payload: { role: 'admin,owner' }
            })
        ]

        await render('/audit')
        await settle()

        const buttons = [...container.querySelectorAll('button')].filter(
            (each) => each.textContent === 'Details'
        )
        await act(async () => (buttons[0] as HTMLButtonElement).click())
        await settle()

        expect(text()).toContain('Roles before')
        expect(text()).toContain('Admin and Owner')
        expect(text()).toContain('Roles after')
        expect(text()).toContain('Member')

        await act(async () => (buttons[1] as HTMLButtonElement).click())
        await settle()

        expect(text()).toContain('Role')
        expect(text()).toContain('Admin and Owner')
    })

    it('says when the network is gone, and reads once it is back', async () => {
        server.permissions = ['audit.read']
        server.audit = [item({ action: 'run.started' }), item({ action: 'run.approved' })]

        const router = await render('/audit')
        await settle()

        onlineManager.setOnline(false)
        await act(async () => router.navigate({ to: '/audit', search: { action: 'run.approved' } }))
        await settle()

        expect(text()).toContain('This browser is offline. The list is read once it is back online.')
        expect(container.querySelector('.waits')).toBeNull()

        onlineManager.setOnline(true)
        await settle()

        expect(rows()).toHaveLength(1)
    })

    it('says a failed next page kept the first rows and retries from its cursor', async () => {
        server.permissions = ['audit.read']
        server.audit = [item({ id: 'a-1' }), item({ id: 'a-2' })]
        server.auditPageSize = 1
        await render('/audit')
        await settle()

        server.auditProblem = {
            status: 503,
            body: { code: 'unavailable', detail: 'The audit log cannot be read just now.' },
            times: 5
        }
        await press('Show older')

        expect(rows()).toHaveLength(1)
        expect(text()).toContain('Older entries were not shown')
        expect(server.requests.at(-1)?.url).toContain('cursor=1')
        server.auditProblem = null
        await press('Try again')

        expect(rows()).toHaveLength(2)
        expect(server.requests.at(-1)?.url).toContain('cursor=1')
    })

    it('says a failed refetch may be out of date, and keeps its rows', async () => {
        server.permissions = ['audit.read']
        server.audit = [item()]
        await render('/audit')
        await settle()

        server.auditFailures = 10
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['audit'] })
        })
        await settle()

        expect(rows()).toHaveLength(1)
        expect(text()).toContain('So this list may be out of date')
    })

    it('does not count a project in the address on a project’s own page', async () => {
        server.permissions = ['audit.read']
        server.audit = [item()]
        await render('/projects/web/audit?project=api')
        await settle()

        expect(text()).not.toContain('Clear filters')
        expect(server.requests.find((request) => request.url.includes('/api/v1/audit?'))?.url).toContain(
            'project=web'
        )
    })

    it('says when the project list behind its filter could not be read, and reads it again', async () => {
        server.permissions = ['audit.read']
        server.audit = [item()]
        server.projectsStatus = 503

        await render('/audit')
        await settle()

        expect(text()).toContain('The project list could not be read.')
        const project = container.querySelectorAll('select')[0] as HTMLSelectElement
        expect([...project.options].some((option) => option.value === 'web')).toBe(false)
        server.projectsStatus = 200
        await press('Try again')

        expect([...project.options].some((option) => option.value === 'web')).toBe(true)
    })

    it('says when the member list behind its filter could not be read, and reads it again', async () => {
        server.permissions = ['audit.read', 'org.manage']
        server.audit = [item()]
        server.membersStatus = 503

        await render('/audit')
        await settle()

        expect(text()).toContain('The member list could not be read.')
        const who = container.querySelectorAll('select')[2] as HTMLSelectElement
        expect([...who.options].some((option) => option.value === 'user:u-alex')).toBe(false)
        server.membersStatus = 200
        server.members = [
            { id: 'm-1', userId: 'u-alex', name: 'Alex', email: 'alex@acme.test', role: 'member' }
        ]
        await press('Try again')

        expect([...who.options].some((option) => option.value === 'user:u-alex')).toBe(true)
    })

    it('narrows by action and by a person of the organization, starting at the first page', async () => {
        server.permissions = ['audit.read', 'org.manage']
        server.members = [
            { id: 'm-1', userId: 'u-alex', name: 'Alex', email: 'alex@acme.test', role: 'member' }
        ]
        server.audit = [
            item({ id: 'a-1' }),
            item({
                id: 'a-2',
                action: 'run.started',
                actor: { type: 'user', id: 'u-alex', name: 'Alex' },
                subject: { type: 'run', id: 'run-1', name: '#12' },
                payload: { number: 12 }
            })
        ]

        const router = await render('/audit')
        await settle()

        const selects = container.querySelectorAll('select')
        const action = selects[1] as HTMLSelectElement
        await act(async () => {
            action.value = 'run.started'
            action.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await settle()

        expect(router.state.location.search).toMatchObject({ action: 'run.started' })
        expect(rows()).toHaveLength(1)
        expect(text()).toContain('Alex started Run #12')
        expect(text()).toContain('1 filter')
        expect(text()).not.toContain('1 filters')
        expect(
            server.requests.filter((request) => request.url.includes('/api/v1/audit?')).at(-1)?.url
        ).toContain('action=run.started')

        const who = container.querySelectorAll('select')[2] as HTMLSelectElement
        await act(async () => {
            who.value = 'user:u-alex'
            who.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await settle()

        expect(router.state.location.search).toMatchObject({ action: 'run.started', who: 'user:u-alex' })
        expect(rows()).toHaveLength(1)
        expect(text()).toContain('2 filters')
        expect(server.requests.at(-1)?.url).toContain('actor=user%3Au-alex')
    })

    it('narrows by a name clicked in a row where people cannot be listed', async () => {
        server.permissions = ['audit.read']
        server.audit = [
            item({ id: 'a-1', actor: { type: 'user', id: 'u-alex', name: 'Alex' } }),
            item({ id: 'a-2', actor: { type: 'user', id: 'u-bob', name: 'Bob' } })
        ]

        const router = await render('/audit')
        await settle()
        await press('Alex')

        expect(router.state.location.search).toMatchObject({ who: 'user:u-alex' })
        expect(rows()).toHaveLength(1)
        expect(server.requests.at(-1)?.url).toContain('actor=user%3Au-alex')
        // The row that was pressed went while the list was read: the keyboard is on what shows the choice.
        expect(document.activeElement).toBe(container.querySelectorAll('select')[2])
    })

    it('takes days in the reader’s zone and sends them as times with a zone', async () => {
        server.permissions = ['audit.read']
        server.audit = [
            item({ id: 'a-1', at: '2026-12-19T09:00:00.000Z' }),
            item({ id: 'a-2', at: '2026-12-20T09:00:00.000Z' })
        ]

        const router = await render('/audit')
        await settle()

        const dates = container.querySelectorAll('input[type="date"]')
        const from = dates[0] as HTMLInputElement
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
                from,
                '2026-12-20'
            )
            from.dispatchEvent(new Event('input', { bubbles: true }))
        })
        await settle()

        expect(router.state.location.search).toMatchObject({ from: '2026-12-20' })
        expect(rows()).toHaveLength(1)
        expect(server.requests.at(-1)?.url).toContain(
            `from=${encodeURIComponent(dayInstant('2026-12-20', false))}`
        )
    })

    it('says when no entry matches and clears the filters', async () => {
        server.permissions = ['audit.read']
        server.audit = [item()]

        const router = await render('/audit')
        await settle()

        const action = container.querySelectorAll('select')[1] as HTMLSelectElement
        await act(async () => {
            action.value = 'run.started'
            action.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await settle()

        expect(text()).toContain('No entries match these filters')
        await press('Clear filters')

        expect(router.state.location.search).toEqual({})
        expect(rows()).toHaveLength(1)
        expect(document.activeElement).toBe(container.querySelector('select'))
    })

    it('shows the server’s refusal of a filter it does not know, and clears it', async () => {
        server.permissions = ['audit.read']
        server.audit = [item()]

        const router = await render('/audit?action=run.exploded')
        await settle()

        expect(text()).toContain('Change Action')
        await press('Clear filters')

        expect(router.state.location.search).toEqual({})
        expect(rows()).toHaveLength(1)
    })

    it('narrows by a project on the organization’s list', async () => {
        server.permissions = ['audit.read']
        server.audit = [item()]

        const router = await render('/audit')
        await settle()

        expect(container.querySelectorAll('select')).toHaveLength(3)
        const project = container.querySelectorAll('select')[0] as HTMLSelectElement
        await act(async () => {
            project.value = 'web'
            project.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await settle()

        expect(router.state.location.search).toMatchObject({ project: 'web' })
        expect(server.requests.at(-1)?.url).toContain('project=web')
    })

    it('starts a new filter at the first page', async () => {
        server.permissions = ['audit.read']
        server.audit = [
            item({
                id: 'a-1',
                action: 'run.started',
                subject: { type: 'run', id: 'run-1', name: '#1' },
                payload: { number: 1 }
            }),
            item({ id: 'a-2' }),
            item({
                id: 'a-3',
                action: 'run.started',
                subject: { type: 'run', id: 'run-2', name: '#2' },
                payload: { number: 2 }
            })
        ]
        server.auditPageSize = 2

        const router = await render('/audit')
        await settle()
        await press('Show older')
        expect(rows()).toHaveLength(3)

        const action = container.querySelectorAll('select')[1] as HTMLSelectElement
        await act(async () => {
            action.value = 'run.started'
            action.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await settle()

        expect(router.state.location.search).toMatchObject({ action: 'run.started' })
        expect(rows()).toHaveLength(2)
        expect(
            server.requests.filter((request) => request.url.includes('/api/v1/audit?')).at(-1)?.url
        ).not.toContain('cursor=')
    })

    it('leaves the project filter out of a project’s list', async () => {
        server.permissions = ['audit.read']
        server.audit = [item()]
        await render('/projects/web/audit')
        await settle()

        expect(container.querySelectorAll('select')).toHaveLength(2)
    })

    it('says when the organization switched and when the session ended', async () => {
        server.permissions = ['audit.read']
        server.audit = [item()]
        await render('/audit')
        await settle()

        server.working = 'o-2'
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()

        expect(text()).toContain('so this page for Acme stopped')

        server.working = 'o-1'
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()
        server.me = 'ended'
        await act(async () => {
            await queries.invalidateQueries({ queryKey: ['me'] })
        })
        await settle()

        expect(text()).toContain('Your session ended')
    })

    it('offers Audit in the organization menu only to a reader of the organization', async () => {
        server.permissions = ['audit.read']
        await render('/audit', true)
        await settle()

        const link = container.querySelector('nav[aria-label="Main"] a[href="/audit"]')
        expect(link?.textContent).toBe('Audit')

        server.permissions = []
        await render('/audit', true)
        await settle()

        expect(container.querySelector('nav[aria-label="Main"] a[href="/audit"]')).toBeNull()
    })

    it('offers Audit in a project menu to its project reader', async () => {
        server.permissions = []
        server.projectPermissions = ['audit.read']
        await render('/projects/web/releases', true)
        await settle()

        expect(
            container.querySelector('nav[aria-label="Project"] a[href="/projects/web/audit"]')?.textContent
        ).toBe('Audit')
    })

    it('offers Audit in a project menu to its organization reader', async () => {
        server.permissions = ['audit.read']
        server.projectPermissions = []
        await render('/projects/web/releases', true)
        await settle()

        expect(
            container.querySelector('nav[aria-label="Project"] a[href="/projects/web/audit"]')?.textContent
        ).toBe('Audit')
    })

    it('leaves Audit out of a project menu for someone with neither', async () => {
        server.permissions = []
        server.projectPermissions = []
        await render('/projects/web/releases', true)
        await settle()

        expect(container.querySelector('nav[aria-label="Project"] a[href="/projects/web/audit"]')).toBeNull()
    })
})
