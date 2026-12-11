// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// An organization's connections, against the scripted server (11 §3, 09 D-09.31): the form comes from what
// each connector declares, and a secret typed in never comes back.

import { act } from 'react'
import { describe, expect, it } from 'vitest'
import type { ConnectorKindView } from '../api.ts'
import {
    alert,
    button,
    connectionAt,
    container,
    press,
    render,
    scriptedPages,
    sent,
    server,
    settle,
    type
} from './project-pages.fixtures.tsx'

scriptedPages()

const GITHUB: ConnectorKindView = {
    kind: 'github',
    name: 'GitHub',
    version: '0.0.0',
    capabilities: ['scm', 'executor'],
    executorKinds: ['github.workflow_dispatch'],
    connection: {
        fields: [
            { key: 'clientId', label: 'Client ID', help: 'On the App’s page.', type: 'text', required: true },
            { key: 'appId', label: 'App ID', help: 'Under About.', type: 'number' },
            { key: 'apiUrl', label: 'API URL', help: 'For GitHub Enterprise Server.', type: 'url' }
        ],
        secrets: [
            {
                name: 'PRIVATE_KEY',
                label: 'Private key',
                help: 'The .pem file.',
                required: true,
                multiline: true
            },
            { name: 'WEBHOOK_SECRET', label: 'Webhook secret', help: 'Under Webhook.' }
        ],
        setup: { kind: 'form' }
    }
}

const CHAT: ConnectorKindView = {
    kind: 'google_chat',
    name: 'Google Chat',
    version: '0.0.0',
    capabilities: ['notifier'],
    executorKinds: [],
    connection: {
        fields: [
            {
                key: 'registration',
                label: 'Registration',
                help: 'Leave empty.',
                type: 'choice',
                options: ['addon', 'chat_app']
            },
            { key: 'audiences', label: 'Audiences', help: 'The project number.', type: 'list' }
        ],
        secrets: [],
        otherSecrets: { help: 'A webhook URL.' },
        setup: { kind: 'form' }
    }
}

const PEM = '-----BEGIN PRIVATE KEY-----\nnot-a-real-key\n-----END PRIVATE KEY-----'

/** A field by the text of its label. */
const field = (label: string) =>
    container.querySelector(
        `[id="${[...container.querySelectorAll('label')].find((each) => each.textContent === label)?.htmlFor}"]`
    ) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement

async function choose(select: HTMLSelectElement, value: string) {
    await act(async () => {
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
}

const submit = async () => {
    await act(async () => container.querySelector('form')?.requestSubmit())
    await settle()
}

const manage = () => {
    server.permissions = [...server.permissions, 'org.connections.manage']
}

describe('connections', () => {
    it('lists them for every member, and leaves adding one to owners and admins', async () => {
        server.connections = [connectionAt({ status: 'ok' })]
        await render('/connections')

        expect(container.textContent).toContain('GitHub (acme) GitHub · working · secrets PRIVATE_KEY')
        expect(container.textContent).not.toContain('Add a connection')
    })

    it('says to ask an owner or admin when there are none yet', async () => {
        await render('/connections')

        expect(container.textContent).toContain(
            'This organization has no connections yet. Ask an owner or admin of the organization to add one.'
        )
    })

    it('adds one from the form its connector declares, and never shows a secret again', async () => {
        manage()
        server.connectorKinds = [GITHUB, CHAT, { ...CHAT, kind: 'manual', name: 'Manual', connection: null }]
        const router = await render('/connections/new')

        // Only kinds that can be set up here are offered.
        expect([...(field('Kind') as HTMLSelectElement).options].map((option) => option.textContent)).toEqual(
            ['GitHub', 'Google Chat']
        )
        expect(container.textContent).toContain('Client ID')
        expect(container.textContent).toContain('App ID (optional)')
        expect(container.textContent).toContain('Webhook secret (optional)')

        await type(field('Name') as HTMLInputElement, 'GitHub (acme)')
        await type(field('Client ID') as HTMLInputElement, ' Iv23liAcme ')
        await type(field('App ID (optional)') as HTMLInputElement, '12345')
        await type(field('Private key') as HTMLTextAreaElement, PEM)
        await submit()

        expect(sent('POST', '/connections')[0]?.body).toEqual({
            kind: 'github',
            name: 'GitHub (acme)',
            config: { clientId: 'Iv23liAcme', appId: 12345 },
            secrets: { PRIVATE_KEY: PEM }
        })
        expect(router.state.location.pathname).toBe('/connections/c-1')
        expect(container.textContent).toContain('Secret PRIVATE_KEY: version 1, fingerprint')
        expect(container.innerHTML).not.toContain('not-a-real-key')
    })

    it('shows what the server refuses next to the field it is about', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connectionProblem = {
            status: 422,
            body: {
                code: 'validation.failed',
                detail: 'Some settings do not fit GitHub connections.',
                errors: [{ pointer: '/config/apiUrl', code: 'invalid', message: 'API URL: An https:// URL' }]
            }
        }
        await render('/connections/new')
        await type(field('Name') as HTMLInputElement, 'GitHub')
        await type(field('API URL (optional)') as HTMLInputElement, 'http://ghe.example.com')
        await submit()

        expect(alert()).toContain('Some settings do not fit GitHub connections.')
        expect(container.textContent).toContain('For GitHub Enterprise Server.API URL: An https:// URL')
    })

    it('takes other secrets under names of the organization’s choosing where the connector does', async () => {
        manage()
        server.connectorKinds = [GITHUB, CHAT]
        await render('/connections/new')
        await choose(field('Kind') as HTMLSelectElement, 'google_chat')
        await type(field('Name') as HTMLInputElement, 'Chat')
        await choose(field('Registration (optional)') as HTMLSelectElement, 'chat_app')
        await type(field('Audiences (optional)') as HTMLTextAreaElement, '123456789012\n\n')
        await press('Add another secret')
        await type(field('Name 1') as HTMLInputElement, 'RELEASE_HOOK_URL')
        await type(field('Value 1') as HTMLInputElement, 'https://chat.googleapis.com/v1/spaces/A/messages')
        await submit()

        expect(sent('POST', '/connections')[0]?.body).toEqual({
            kind: 'google_chat',
            name: 'Chat',
            config: { registration: 'chat_app', audiences: ['123456789012'] },
            secrets: { RELEASE_HOOK_URL: 'https://chat.googleapis.com/v1/spaces/A/messages' }
        })
    })

    it('changes settings and secrets from the version read, and clears what was typed once saved', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [
            connectionAt({
                config: { clientId: 'Iv23liAcme', appId: 7 },
                secrets: [
                    {
                        name: 'PRIVATE_KEY',
                        version: 1,
                        fingerprint: 'a1b2c3d4',
                        updatedAt: '2026-12-11T09:00:00.000Z'
                    },
                    {
                        name: 'WEBHOOK_SECRET',
                        version: 1,
                        fingerprint: 'e5f6a7b8',
                        updatedAt: '2026-12-11T09:00:00.000Z'
                    }
                ]
            })
        ]
        await render('/connections/c-1')

        // What is stored fills the form; a secret is only said to be set.
        expect((field('Client ID') as HTMLInputElement).value).toBe('Iv23liAcme')
        expect((field('App ID (optional)') as HTMLInputElement).value).toBe('7')
        // A secret it needs can be replaced, not removed.
        expect(container.textContent).not.toContain('Remove PRIVATE_KEY')

        await type(field('Name') as HTMLInputElement, 'GitHub')
        await type(field('Private key (set: type to replace)') as HTMLTextAreaElement, 'new key')
        await act(async () =>
            [...container.querySelectorAll('label')]
                .find((each) => each.textContent?.includes('Remove WEBHOOK_SECRET'))
                ?.querySelector('input')
                ?.click()
        )
        await press('Save')

        expect(sent('PATCH', '/connections/c-1')[0]?.body).toEqual({
            rowVersion: 1,
            name: 'GitHub',
            config: { clientId: 'Iv23liAcme', appId: 7 },
            secrets: { PRIVATE_KEY: 'new key', WEBHOOK_SECRET: null }
        })
        expect(container.textContent).toContain('Secret PRIVATE_KEY: version 2')
        expect(container.textContent).not.toContain('WEBHOOK_SECRET:')
        expect((field('Private key (set: type to replace)') as HTMLTextAreaElement).value).toBe('')
    })

    it('says to reload when someone else changed it first', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [connectionAt()]
        await render('/connections/c-1')
        // Changed elsewhere since the page read it.
        server.connections[0] = connectionAt({ rowVersion: 2 })
        await press('Save')

        expect(alert()).toContain('Someone changed this connection after you opened it')
        expect(container.textContent).toContain('Reload the page to see the change, then make yours again.')
    })

    it('deletes one after asking, and says where one still in use is used', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [connectionAt()]
        server.connectionProblem = {
            status: 409,
            body: {
                code: 'connection.in_use',
                detail: 'A project’s published configuration uses this connection, so it was not deleted.',
                hint: 'Publish those projects without it first.',
                usages: [{ projectId: 'p-1', path: 'sources[repo].connection' }]
            }
        }
        const router = await render('/connections/c-1')

        await press('Delete…')
        await press('Delete GitHub (acme) and its secrets')
        expect(alert()).toContain('Publish those projects without it first.')
        expect(container.textContent).toContain('sources[repo].connection in project p-1')

        await press('Delete GitHub (acme) and its secrets')
        expect(sent('DELETE', '/connections/c-1')).toHaveLength(2)
        expect(router.state.location.pathname).toBe('/connections')
        expect(server.connections).toEqual([])
    })

    it('offers only deleting a connection whose connector the server no longer offers', async () => {
        manage()
        server.connectorKinds = [CHAT]
        server.connections = [connectionAt()]
        await render('/connections/c-1')

        expect(container.textContent).toContain(
            'This server no longer offers GitHub connections: it can only be deleted.'
        )
        expect(button('Save')).toBeUndefined()
    })

    it('shows a member what is set, and nothing to change or delete', async () => {
        server.connections = [connectionAt()]
        await render('/connections/c-1')

        expect(container.textContent).toContain('Secret PRIVATE_KEY: version 1, fingerprint a1b2c3d4')
        expect(button('Save')).toBeUndefined()
        expect(button('Delete…')).toBeUndefined()
    })
})
