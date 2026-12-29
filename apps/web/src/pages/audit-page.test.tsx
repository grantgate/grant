// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The Audit page: its rows, sentences, links, states, paging and who sees it in the menu.
import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import type { AuditItem } from '../api.ts'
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

afterEach(async () => {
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
        expect(container.querySelectorAll('thead th').length).toBe(2)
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

    it('offers Audit in a project menu to its organization reader or its project reader', async () => {
        server.permissions = []
        server.projectPermissions = ['audit.read']
        await render('/projects/web/releases', true)
        await settle()

        expect(
            container.querySelector('nav[aria-label="Project"] a[href="/projects/web/audit"]')?.textContent
        ).toBe('Audit')

        server.projectPermissions = []
        await render('/projects/web/releases', true)
        await settle()

        expect(container.querySelector('nav[aria-label="Project"] a[href="/projects/web/audit"]')).toBeNull()
    })
})
