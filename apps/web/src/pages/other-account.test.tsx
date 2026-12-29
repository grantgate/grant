// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// A page left open while someone else signs in, in another window: what is pressed on it is sent for the
// person it opened for, so the server refuses it, and the page asks who is signed in.

import { act } from 'react'
import { describe, expect, it } from 'vitest'
import {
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

scriptedPages()

const nameOfConnection = () => container.querySelector('input') as HTMLInputElement
const inputs = () => [...container.querySelectorAll('input')] as HTMLInputElement[]

const submit = async () => {
    await act(async () => container.querySelector('form')?.requestSubmit())
    await settle()
}

const manage = () => {
    server.permissions = [...server.permissions, 'org.connections.manage']
    server.connections = [connectionAt({ id: 'c-github' })]
    server.connectorKinds = [
        {
            kind: 'github',
            name: 'GitHub',
            version: '0.0.0',
            capabilities: ['scm'],
            executorKinds: [],
            connection: { fields: [], secrets: [], setup: { kind: 'form' } }
        }
    ]
}

const reads = () => sent('GET', '/api/v1/me').length

/** Someone else signs in before the page has read it again; then `write` is pressed. */
async function asAnother(write: () => Promise<unknown>, method: string, path: string) {
    const before = reads()
    server.userId = 'u-other'
    await write()

    expect(sent(method, path).map((request) => request.viewer)).toEqual(['u-owner'])
    expect(reads()).toBeGreaterThan(before)
}

/** An export the server read and found nothing to ask about. */
const checked = {
    kind: 'grant.template',
    metadata: { id: 'web-app', name: 'Web app', version: '1.0.0', description: 'Ship a web app.' },
    docs: { summary: 'One button to production.' },
    project: { slug: 'shop', name: 'Shop' },
    placeholders: [],
    secrets: [],
    risks: {
        executors: [],
        hosts: [],
        runners: [],
        unconfirmed: [],
        hidingRules: [],
        webhooks: [],
        remoteOptions: [],
        approvers: []
    },
    errors: [],
    warnings: []
}

const source = () => container.querySelector('textarea[aria-label="The export"]') as HTMLTextAreaElement

describe('a write pressed once someone else is signed in', () => {
    it('adds no connection', async () => {
        manage()
        server.connections = []
        await render('/connections/new')
        await type(nameOfConnection(), 'GitHub')

        await asAnother(submit, 'POST', '/api/v1/connections')

        expect(server.connections).toEqual([])
    })

    it('saves no change to a connection', async () => {
        manage()
        await render('/connections/c-github')
        await type(nameOfConnection(), 'Renamed')

        await asAnother(() => press('Save'), 'PATCH', '/connections/c-github')

        expect(server.connections[0]?.name).toBe('GitHub (acme)')
    })

    it('tests no connection', async () => {
        manage()
        await render('/connections/c-github')

        await asAnother(() => press('Test the connection'), 'POST', '/connections/c-github/test')
    })

    it('deletes no connection', async () => {
        manage()
        await render('/connections/c-github')
        await press('Delete…')

        await asAnother(
            () => press('Delete GitHub (acme) and its secrets'),
            'DELETE',
            '/connections/c-github'
        )

        expect(server.connections).toHaveLength(1)
    })

    it('creates no project', async () => {
        await render('/projects')
        const [name, slug] = inputs()
        await type(name as HTMLInputElement, 'Shop')
        await type(slug as HTMLInputElement, 'shop')
        const before = server.projects.length

        await asAnother(submit, 'POST', '/api/v1/projects')

        expect(server.projects).toHaveLength(before)
    })

    it('checks no export to import', async () => {
        server.importCheck = checked
        await render('/import')
        await type(source(), '{"kind":"grant.template"}')

        await asAnother(() => press('Check'), 'POST', '/import/check')

        expect(button('Create the project with this draft')).toBeUndefined()
    })

    it('imports no project', async () => {
        server.importCheck = checked
        await render('/import')
        await type(source(), '{"kind":"grant.template"}')
        await press('Check')
        const review = container.querySelector('form > label input[type="checkbox"]') as HTMLInputElement
        await act(async () => review.click())
        const before = server.projects.length

        await asAnother(submit, 'POST', '/projects/import')

        expect(server.projects).toHaveLength(before)
    })

    it('exports nothing', async () => {
        server.published = {
            revisionId: 'r-1',
            number: 3,
            publishedAt: '2026-12-10T10:00:00.000Z',
            document: { schemaVersion: 1 }
        }
        server.exportAnswer = { kind: 'grant.template' }
        await render('/projects/web/export')

        await asAnother(() => press('Export'), 'POST', '/projects/web/export')

        expect(button('Download')).toBeUndefined()
    })
})

describe('a page that reads once someone else is signed in', () => {
    it.each(['o-1', 'o-2'])('stops and says so, whatever organization they work in (%s)', async (working) => {
        manage()
        await render('/connections')
        server.userId = 'u-other'
        server.working = working

        await act(async () => void queries.invalidateQueries({ queryKey: ['connections'] }))
        await settle()

        expect(sent('GET', '/api/v1/connections').at(-1)?.viewer).toBe('u-owner')
        expect(container.querySelector('[role=alert]')?.textContent).toMatch(
            /signed in since this page opened/
        )
        expect(reads()).toBeGreaterThan(1)
    })
})
