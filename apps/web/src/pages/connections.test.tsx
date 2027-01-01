// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// An organization's connections, against the scripted server (11 §3, 09 D-09.31): the form comes from what
// each connector declares, and a secret typed in never comes back.

import { act } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ConnectorKindView } from '../api.ts'
import { helpLoader } from '../help-texts.ts'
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

scriptedPages()

afterEach(async () => {
    await chooseLocale('en', false)
})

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

        expect(cells()).toEqual(['GitHub (acme)GitHub', 'working', 'PRIVATE_KEY'])
        expect(container.textContent).not.toContain('Add a connection')
    })

    const cells = () => [...container.querySelectorAll('tbody tr > *')].map((each) => each.textContent)

    it.each([
        ['pending', 'quiet', 'not checked yet'],
        ['degraded', 'wait', 'working, with problems'],
        ['error', 'fail', 'not working'],
        ['disabled', 'quiet', 'turned off']
    ] as const)('stamps one that is %s, with what was said of it', async (status, tone, word) => {
        server.connections = [connectionAt({ status, statusDetail: 'The key was refused.', secrets: [] })]
        await render('/connections')

        expect(cells()).toEqual(['GitHub (acme)GitHub', `${word}The key was refused.`, '—'])
        expect(container.querySelector('tbody .stamp')?.className).toBe(`stamp stamp--${tone}`)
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
        // The field says it is wrong, and what with, to whoever does not see where the words are.
        const input = field('API URL (optional)') as HTMLInputElement
        const described = input.getAttribute('aria-describedby')?.split(' ') ?? []
        expect(input.getAttribute('aria-invalid')).toBe('true')
        expect(described.map((id) => container.querySelector(`[id="${id}"]`)?.textContent)).toContain(
            'API URL: An https:// URL'
        )
        expect(field('Name')?.getAttribute('aria-invalid')).toBeNull()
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

    /** The first button under "Delete it". */
    const atDelete = () =>
        [...container.querySelectorAll('section')]
            .find((each) => each.querySelector('h2')?.textContent === 'Delete it')
            ?.querySelector('button') as HTMLButtonElement

    const click = async (target: HTMLElement) => {
        await act(async () => target.click())
        await settle()
    }

    it('cannot delete by a second press where the first one was', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [connectionAt()]
        await render('/connections/c-1')
        const asking = atDelete()

        await click(asking)

        expect(atDelete()).not.toBe(asking)
        expect(atDelete().textContent).toBe('Cancel')
        expect(document.activeElement).toBe(atDelete())
        await click(atDelete())

        expect(sent('DELETE', '/connections/c-1')).toEqual([])
        expect(atDelete().textContent).toBe('Delete…')
        expect(document.activeElement).toBe(atDelete())
    })

    it('is headed by its name once that is read, and "Connection" until then', async () => {
        server.connections = [connectionAt()]
        let read = () => {}
        server.holdConnectionGet = new Promise<void>((resolve) => {
            read = resolve
        })
        await render('/connections/c-1')
        const heading = () => container.querySelector('h1')?.textContent

        expect(heading()).toBe('Connection')
        await act(async () => read())
        await settle()

        expect(heading()).toBe('GitHub (acme)')
    })

    it('keeps the plain heading where it cannot be read', async () => {
        server.connectionReadDown = true
        await render('/connections/c-1')

        expect(container.querySelector('h1')?.textContent).toBe('Connection')
        expect(alert()).not.toBe('')
    })

    /** What the field with this label says is wrong with it. */
    const wrong = (label: string) => {
        const input = field(label)
        const described = input.getAttribute('aria-describedby')?.split(' ') ?? []

        return input.getAttribute('aria-invalid') === 'true'
            ? described.map((id) => container.querySelector(`[id="${id}"]`)?.textContent).join(' ')
            : null
    }

    it.each([
        ['a new one', '/connections/new'],
        ['one that is there', '/connections/c-1']
    ])('keeps what is wrong with a row of secrets on that row, for %s', async (_case, path) => {
        manage()
        server.connectorKinds = [CHAT]
        server.connections = [connectionAt({ kind: 'google_chat', kindName: 'Google Chat', secrets: [] })]
        await render(path)
        for (let row = 0; row < 3; row += 1) await press('Add another secret')
        await type(field('Value 1') as HTMLInputElement, 'nameless')
        await type(field('Name 2') as HTMLInputElement, 'GOOD')
        await type(field('Value 2') as HTMLInputElement, 'whole')
        await type(field('Name 3') as HTMLInputElement, 'EMPTY')
        await submit()

        expect(wrong('Name 1')).toContain('Name it, such as RELEASE_HOOK_URL')
        expect(wrong('Value 1')).toBeNull()
        expect(wrong('Value 3')).toBe('Give it a value, or clear its name')

        await press('Remove row 2')

        expect(wrong('Name 1')).toContain('Name it')
        expect(wrong('Value 2')).toBe('Give it a value, or clear its name')

        await press('Remove row 1')

        expect(wrong('Name 1')).toBeNull()
        expect(wrong('Value 1')).toBe('Give it a value, or clear its name')
        expect(container.textContent).not.toContain('Name it')
    })

    it('re-translates what a row lacks and the form error after a language switch', async () => {
        await chooseLocale('en', false)
        manage()
        server.connectorKinds = [CHAT]
        server.connections = [connectionAt({ kind: 'google_chat', kindName: 'Google Chat', secrets: [] })]
        await render('/connections/new')
        await press('Add another secret')
        await type(field('Value 1') as HTMLInputElement, 'nameless')
        await submit()

        expect(wrong('Name 1')).toBe('Name it, such as RELEASE_HOOK_URL, or clear its value')
        expect(alert()).toContain('Some other secrets are not complete.')

        await chooseLocale('th')
        await settle()

        expect(wrong('ชื่อ 1')).toBe('ตั้งชื่อ เช่น RELEASE_HOOK_URL หรือล้างค่าของมัน')
        expect(alert()).toContain('Secret อื่น ๆ ยังไม่ครบ')
        expect(alert()).not.toContain('Some other secrets are not complete.')
    })

    it('re-translates the endpoint copy failure after a language switch', async () => {
        await chooseLocale('en', false)
        const url = 'https://grant.example.com/hooks/c-1'
        server.connections = [connectionAt({ kind: 'google_chat', kindName: 'Google Chat', hookUrl: url })]
        await render('/connections/c-1')
        vi.stubGlobal('navigator', { ...navigator, clipboard: undefined })
        await press('Copy')

        expect(alert()).toBe('This page could not copy. Select the URL and copy it yourself.')

        await chooseLocale('th')
        await settle()

        expect(alert()).toBe('หน้านี้คัดลอกไม่ได้ เลือก URL แล้วคัดลอกเอง')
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
        expect(container.textContent).toContain('sources[repo].connection in project Web (web)')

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

    it('shows the endpoint URL to give a service that sends events, and copies it', async () => {
        const url = 'https://grant.example.com/hooks/c-1'

        server.connections = [connectionAt({ kind: 'google_chat', kindName: 'Google Chat', hookUrl: url })]
        await render('/connections/c-1')

        const shown = field('Endpoint URL') as HTMLInputElement

        expect(shown.value).toBe(url)
        expect(shown.readOnly).toBe(true)
        expect(container.textContent).toContain('Give this to the Google Chat app as its endpoint URL')

        vi.stubGlobal('navigator', { ...navigator, clipboard: undefined })
        await press('Copy')
        expect(alert()).toContain('Select the URL and copy it yourself')

        const writeText = vi.fn(async () => {})
        vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
        await press('Copy')
        expect(writeText).toHaveBeenCalledWith(url)
        expect(alert()).toBe('')

        // Refused this time: the same advice, not the browser's own words, and no longer "Copied".
        writeText.mockRejectedValueOnce(new DOMException('Write permission denied.', 'NotAllowedError'))
        await press('Copied')
        expect(alert()).toBe('This page could not copy. Select the URL and copy it yourself.')
        expect(button('Copy')).toBeDefined()
    })

    it('says under the URL what the connector adds of it, to those who set it up', async () => {
        manage()
        server.connectorKinds = [
            {
                ...CHAT,
                connection: {
                    ...(CHAT.connection as NonNullable<ConnectorKindView['connection']>),
                    endpoint: { help: 'Only buttons need it.' }
                }
            }
        ]
        server.connections = [
            connectionAt({ kind: 'google_chat', config: {}, hookUrl: 'https://grant.example.com/hooks/c-1' })
        ]
        await render('/connections/c-1')

        expect(container.textContent).toContain('can reach. Only buttons need it.')
    })

    it('shows no endpoint URL for a connector that is sent nothing', async () => {
        server.connections = [connectionAt()]
        await render('/connections/c-1')

        expect(container.textContent).not.toContain('Endpoint URL')
        expect(button('Copy')).toBeUndefined()
    })

    it('shows a member what is set, and nothing to change or delete', async () => {
        server.connections = [connectionAt()]
        await render('/connections/c-1')

        expect(container.textContent).toContain('Secret PRIVATE_KEY: version 1, fingerprint a1b2c3d4')
        const line = container.querySelector('li')
        expect([...(line?.querySelectorAll('code') ?? [])].map((each) => each.textContent)).toEqual([
            'PRIVATE_KEY',
            'a1b2c3d4'
        ])
        const moment = new Intl.DateTimeFormat('en-GB', {
            dateStyle: 'medium',
            timeStyle: 'short'
        }).format(new Date('2026-12-11T09:00:00.000Z'))
        expect(line?.textContent).toContain(`set ${moment}`)
        expect(button('Save')).toBeUndefined()
        expect(button('Delete…')).toBeUndefined()
    })

    it('says it saved a change, and starts the form again from what was saved', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [connectionAt()]
        await render('/connections/c-1')
        await type(field('Name') as HTMLInputElement, 'Renamed')
        await press('Save')

        expect(container.querySelector('[role="status"]')?.textContent).toBe('Saved.')
        expect((field('Name') as HTMLInputElement).value).toBe('Renamed')
        // Saved from the version it read; the next save goes from the one it wrote.
        await press('Save')
        expect(
            sent('PATCH', '/connections/c-1').map((each) => (each.body as { rowVersion: number }).rowVersion)
        ).toEqual([1, 2])
    })

    it('keeps what is typed when a read of the connection fails, and says so', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [connectionAt()]
        await render('/connections/c-1')
        await type(field('Private key (set: type to replace)') as HTMLTextAreaElement, PEM)

        server.connectionReadDown = true
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['connection'] }).catch(() => {})
        })
        await settle()

        expect(alert()).toContain('The connection could not be read.')
        expect((field('Private key (set: type to replace)') as HTMLTextAreaElement).value).toBe(PEM)
    })

    it('keeps what is typed when someone else saves, and says saving it will be refused', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [connectionAt()]
        await render('/connections/c-1')
        await type(field('Name') as HTMLInputElement, 'Mine')

        server.connections[0] = connectionAt({ name: 'Theirs', rowVersion: 2 })
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['connection'] })
        })
        await settle()

        expect(container.textContent).toContain('Someone else changed this connection since you opened it.')
        expect((field('Name') as HTMLInputElement).value).toBe('Mine')

        await press('Save')
        expect(
            (sent('PATCH', '/connections/c-1')[0]?.body as { rowVersion: number } | undefined)?.rowVersion
        ).toBe(1)
        expect(alert()).toContain('Someone changed this connection after you opened it')
    })

    it('takes a secret removed and set again, at version 1 again, for a change of someone else', async () => {
        const secret = (fingerprint: string) => [
            { name: 'PRIVATE_KEY', version: 1, fingerprint, updatedAt: '2026-12-11T09:00:00.000Z' }
        ]
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [connectionAt({ secrets: secret('a1b2c3d4') })]
        await render('/connections/c-1')
        await type(field('Name') as HTMLInputElement, 'Mine')

        server.connections[0] = connectionAt({ secrets: secret('e5f6a7b8'), rowVersion: 3 })
        await act(async () => {
            await queries.refetchQueries({ queryKey: ['connection'] })
        })
        await settle()

        expect(container.textContent).toContain('Someone else changed this connection since you opened it.')
        await press('Save')
        expect(sent('PATCH', '/connections/c-1')[0]?.body).toMatchObject({ rowVersion: 1 })
    })

    it('says why there is no form when the connector kinds cannot be read', async () => {
        manage()
        server.kindsDown = true
        server.connections = [connectionAt()]
        await render('/connections/c-1')

        expect(container.textContent).toContain('The form to change it could not be loaded.')
        expect(alert()).toContain('The connector kinds could not be read.')
    })

    it('sends back settings the connector does not declare, as stored', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [connectionAt({ config: { clientId: 'Iv23liAcme', owner: 'acme' } })]
        await render('/connections/c-1')
        await press('Save')

        expect(
            (sent('PATCH', '/connections/c-1')[0]?.body as { config: unknown } | undefined)?.config
        ).toEqual({
            owner: 'acme',
            clientId: 'Iv23liAcme'
        })
    })

    it('offers only removing a secret the connector does not keep, and a removed one cannot be typed', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [
            connectionAt({
                secrets: [
                    {
                        name: 'PRIVATE_KEY',
                        version: 1,
                        fingerprint: 'a1b2c3d4',
                        updatedAt: '2026-12-11T09:00:00.000Z'
                    },
                    {
                        name: 'TOKEN',
                        version: 1,
                        fingerprint: 'e5f6a7b8',
                        updatedAt: '2026-12-11T09:00:00.000Z'
                    },
                    {
                        name: 'WEBHOOK_SECRET',
                        version: 1,
                        fingerprint: 'c9d0e1f2',
                        updatedAt: '2026-12-11T09:00:00.000Z'
                    }
                ]
            })
        ]
        await render('/connections/c-1')

        expect(container.textContent).toContain('Secret TOKEN is not one GitHub connections keep.')
        expect([...container.querySelectorAll('code')].some((each) => each.textContent === 'TOKEN')).toBe(
            true
        )
        expect(field('TOKEN (set: type to replace)')).toBeNull()

        const tick = async (secret: string) =>
            act(async () =>
                [...container.querySelectorAll('label')]
                    .find((each) => each.textContent?.includes(`Remove ${secret}`))
                    ?.querySelector('input')
                    ?.click()
            )

        await type(field('Webhook secret (set: type to replace)') as HTMLInputElement, 'typed')
        await tick('WEBHOOK_SECRET')
        expect((field('Webhook secret (set: type to replace)') as HTMLInputElement).disabled).toBe(true)
        expect((field('Webhook secret (set: type to replace)') as HTMLInputElement).value).toBe('')
        await tick('TOKEN')
        await press('Save')

        expect(
            (sent('PATCH', '/connections/c-1')[0]?.body as { secrets: unknown } | undefined)?.secrets
        ).toEqual({
            WEBHOOK_SECRET: null,
            TOKEN: null
        })
    })

    it('drops the refusal of the rows with the rows, when another kind is chosen', async () => {
        manage()
        server.connectorKinds = [CHAT, GITHUB]
        await render('/connections/new')
        await type(field('Name') as HTMLInputElement, 'Chat')
        await press('Add another secret')
        await type(field('Value 1') as HTMLInputElement, 'nameless')
        await submit()
        expect(alert()).toContain('Some other secrets are not complete.')

        await choose(field('Kind') as HTMLSelectElement, 'github')

        expect(alert()).toBe('')
    })

    it('refuses another secret with a value but no name, rather than drop it', async () => {
        manage()
        server.connectorKinds = [CHAT]
        await render('/connections/new')
        await type(field('Name') as HTMLInputElement, 'Chat')
        await press('Add another secret')
        await type(field('Value 1') as HTMLInputElement, 'https://chat.googleapis.com/v1/spaces/A/messages')
        await submit()

        expect(sent('POST', '/connections')).toEqual([])
        expect(alert()).toContain('Some other secrets are not complete.')
        expect(container.textContent).toContain('Name it, such as RELEASE_HOOK_URL, or clear its value')

        await press('Remove row 1')
        await submit()
        expect(sent('POST', '/connections')).toHaveLength(1)
    })

    it('shows every issue the server names, also those no field holds', async () => {
        manage()
        server.connectorKinds = [GITHUB, CHAT]
        server.connectionProblem = {
            status: 422,
            body: {
                code: 'validation.failed',
                detail: 'Send {"kind": "…", "name": "…"}.',
                errors: [
                    { pointer: '/name', code: 'custom', message: 'One line of text' },
                    { pointer: '/secrets', code: 'custom', message: 'At most 20 secrets' },
                    {
                        pointer: '/secrets/release_hook_url',
                        code: 'invalid_format',
                        message: 'An upper-case name such as PRIVATE_KEY'
                    }
                ]
            }
        }
        await render('/connections/new')
        await type(field('Name') as HTMLInputElement, 'GitHub')
        await submit()

        expect(container.textContent).toContain(
            'How projects will see it, such as GitHub (acme).One line of text'
        )
        expect(container.textContent).toContain('/secrets At most 20 secrets')
        // Not about this form's rows: listed with its place.
        expect(container.textContent).toContain(
            '/secrets/release_hook_url An upper-case name such as PRIVATE_KEY'
        )

        // Another kind starts without the last one's refusal.
        await choose(field('Kind') as HTMLSelectElement, 'google_chat')
        expect(alert()).toBe('')
    })

    it('sends a whole number too large to send exactly as typed, for the server to say so', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        await render('/connections/new')
        await type(field('Name') as HTMLInputElement, 'GitHub')
        await type(field('Client ID') as HTMLInputElement, 'x')
        await type(field('App ID (optional)') as HTMLInputElement, '99999999999999999999')
        await submit()

        expect((sent('POST', '/connections')[0]?.body as { config: unknown } | undefined)?.config).toEqual({
            clientId: 'x',
            appId: '99999999999999999999'
        })
    })

    it('keeps what it saved when a read that started before the save answers after it', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [connectionAt()]
        await render('/connections/c-1')

        let release = () => {}
        server.holdConnectionGet = new Promise((resolve) => {
            release = resolve
        })
        // A read of version 1 is on its way…
        const reading = queries.refetchQueries({ queryKey: ['connection'] }).catch(() => {})
        await settle()
        server.holdConnectionGet = null
        await type(field('Name') as HTMLInputElement, 'Renamed')
        await press('Save')
        // …and answers after the save wrote version 2.
        release()
        await act(async () => {
            await reading
        })
        await settle()

        expect(container.textContent).not.toContain('Someone else changed this connection')
        await press('Save')
        expect(
            sent('PATCH', '/connections/c-1').map((each) => (each.body as { rowVersion: number }).rowVersion)
        ).toEqual([1, 2])
    })

    it('refuses two values under one secret name, rather than keep only one', async () => {
        manage()
        server.connectorKinds = [CHAT]
        server.connections = [
            connectionAt({
                kind: 'google_chat',
                kindName: 'Google Chat',
                config: {},
                secrets: [
                    {
                        name: 'OLD_HOOK',
                        version: 1,
                        fingerprint: 'a1b2c3d4',
                        updatedAt: '2026-12-11T09:00:00.000Z'
                    }
                ]
            })
        ]
        await render('/connections/c-1')

        for (const [index, name] of ['RELEASE_HOOK_URL', 'RELEASE_HOOK_URL', 'OLD_HOOK'].entries()) {
            await press('Add another secret')
            await type(field(`Name ${index + 1}`) as HTMLInputElement, name)
            await type(field(`Value ${index + 1}`) as HTMLInputElement, `https://chat.example/${index}`)
        }

        await press('Save')

        expect(sent('PATCH', '/connections/c-1')).toEqual([])
        expect(container.textContent).toContain('Row 1 has this name too: keep one of them')
        expect(container.textContent).toContain('OLD_HOOK has its own field above: type its value there')
    })

    it('keeps a stored setting the form cannot show as it is, and shows a choice no longer offered', async () => {
        manage()
        server.connectorKinds = [CHAT]
        server.connections = [
            connectionAt({
                kind: 'google_chat',
                kindName: 'Google Chat',
                config: { audiences: { project: 1 }, registration: 'Addon' },
                secrets: []
            })
        ]
        await render('/connections/c-1')

        expect(container.textContent).toContain(
            'Stored as something this form cannot show, so it is kept as it is.'
        )
        expect(
            [...(field('Registration (optional)') as HTMLSelectElement).options].map(
                (option) => option.textContent
            )
        ).toEqual(['Not set', 'Addon (not offered)', 'addon', 'chat_app'])

        await choose(field('Registration (optional)') as HTMLSelectElement, '')
        await press('Save')

        expect(
            (sent('PATCH', '/connections/c-1')[0]?.body as { config: unknown } | undefined)?.config
        ).toEqual({
            audiences: { project: 1 }
        })
    })

    it('masks a pasted key until asked to show it', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        await render('/connections/new')

        const key = field('Private key') as HTMLTextAreaElement

        await type(key, PEM)
        expect(key.className).toContain('[-webkit-text-security:disc]')
        await press('Show Private key')
        expect(key.className).not.toContain('text-security')
        await press('Hide Private key')
        expect(key.className).toContain('[-webkit-text-security:disc]')
    })

    it('says what the server refuses about a secret the connector no longer keeps', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [
            connectionAt({
                secrets: [
                    {
                        name: 'PRIVATE_KEY',
                        version: 1,
                        fingerprint: 'a1b2c3d4',
                        updatedAt: '2026-12-11T09:00:00.000Z'
                    },
                    {
                        name: 'TOKEN',
                        version: 1,
                        fingerprint: 'e5f6a7b8',
                        updatedAt: '2026-12-11T09:00:00.000Z'
                    }
                ]
            })
        ]
        server.connectionProblem = {
            status: 422,
            body: {
                code: 'validation.failed',
                detail: 'Some settings do not fit GitHub connections.',
                errors: [{ pointer: '/secrets/TOKEN', code: 'unknown_secret', message: 'Remove it instead' }]
            }
        }
        await render('/connections/c-1')
        await press('Save')

        const block = [...container.querySelectorAll('div')].find((each) =>
            each.textContent?.startsWith('Secret TOKEN is not one GitHub connections keep.')
        )

        expect(block?.textContent).toContain('Remove it instead')
    })

    it('forgets a deleted connection, so going back to it shows it is gone', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [connectionAt()]
        const router = await render('/connections/c-1')

        await press('Delete…')
        await press('Delete GitHub (acme) and its secrets')
        expect(router.state.location.pathname).toBe('/connections')

        await act(async () => router.history.back())
        await settle()

        expect(router.state.location.pathname).toBe('/connections/c-1')
        expect(alert()).toContain('There is no such connection in this organization.')
        expect(button('Save')).toBeUndefined()
    })

    it('tests a connection and shows what each check found, the status following', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [connectionAt()]
        server.connectionTest = (connection) => ({
            status: 'degraded',
            checks: [
                { id: 'sign_in', status: 'ok', message: 'Signs in as the GitHub App Grant.' },
                { id: 'installed', status: 'warn', message: 'The App is not installed anywhere yet.' }
            ],
            checkedAt: '2026-12-11T10:00:00.000Z',
            recorded: true,
            connection: {
                ...connection,
                status: 'degraded',
                statusDetail: 'The App is not installed anywhere yet.'
            }
        })
        await render('/connections/c-1')

        expect(container.textContent).toContain('GitHub · not checked yet')
        await press('Test the connection')

        expect(sent('POST', '/connections/c-1/test')).toHaveLength(1)
        expect(container.textContent).toContain(
            'It works, with problems:OK: Signs in as the GitHub App Grant.Warning: The App is not installed anywhere yet.'
        )
        expect(container.textContent).toContain(
            'GitHub · working, with problems: The App is not installed anywhere yet.'
        )
        expect(container.textContent).not.toContain('changed while it was tested')
        // Testing is not an edit: the form still saves from the version it read.
        await press('Save')
        expect(
            (sent('PATCH', '/connections/c-1')[0]?.body as { rowVersion: number } | undefined)?.rowVersion
        ).toBe(1)
    })

    it('says when a connection cannot be tested', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [connectionAt()]
        server.connectionProblem = {
            status: 422,
            body: {
                code: 'connection.untestable',
                detail: 'GitHub connections cannot be tested from Grant yet.'
            }
        }
        await render('/connections/c-1')
        await press('Test the connection')

        expect(alert()).toContain('GitHub connections cannot be tested from Grant yet.')
    })

    it('clears a test’s result once a change is saved, and says when a result was not recorded', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [connectionAt()]
        await render('/connections/c-1')
        await press('Test the connection')
        expect(container.textContent).toContain('It works.')

        await type(field('Private key (set: type to replace)') as HTMLTextAreaElement, PEM)
        await press('Save')
        expect(container.textContent).not.toContain('It works.')

        server.connectionTest = (connection) => ({
            status: 'error',
            checks: [{ id: 'sign_in', status: 'fail', message: 'Refused.' }],
            checkedAt: '2026-12-11T10:00:00.000Z',
            recorded: false,
            connection
        })
        await press('Test the connection')
        expect(container.textContent).toContain('The connection changed while it was tested')
    })

    it('keeps a newer connection than the one a test answers with', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [connectionAt({ rowVersion: 2, name: 'Newer' })]
        server.connectionTest = () => ({
            status: 'ok',
            checks: [],
            checkedAt: '2026-12-11T10:00:00.000Z',
            recorded: true,
            connection: connectionAt({ rowVersion: 1, name: 'Older' })
        })
        await render('/connections/c-1')
        await press('Test the connection')

        expect(container.textContent).toContain('Newer')
        expect(container.textContent).not.toContain('Older')
        expect(container.textContent).not.toContain('Someone else changed this connection')
    })

    it('updates the page opened by an id in capitals once tested', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [connectionAt({ id: 'c-abc' })]
        server.connectionTest = (connection) => ({
            status: 'ok',
            checks: [],
            checkedAt: '2026-12-11T10:00:00.000Z',
            recorded: true,
            connection: { ...connection, status: 'ok' }
        })
        await render('/connections/C-ABC')
        await press('Test the connection')

        expect(container.textContent).toContain('GitHub · working')
    })

    it('keeps a test’s result when the connection changed while it ran, and says why it is not recorded', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [connectionAt()]
        server.connectionTest = (connection) => ({
            status: 'ok',
            checks: [{ id: 'sign_in', status: 'ok', message: 'Signs in.' }],
            checkedAt: '2026-12-11T10:00:00.000Z',
            recorded: false,
            // Saved by someone else while it ran.
            connection: { ...connection, rowVersion: 2, name: 'Renamed elsewhere' }
        })
        await render('/connections/c-1')
        await press('Test the connection')

        expect(container.textContent).toContain('Renamed elsewhere')
        expect(container.textContent).toContain('The connection changed while it was tested')
        expect(container.textContent).toContain('It works.')
    })
})

describe('connections in Thai', () => {
    it('says the list and a failing health in Thai, with the server detail as it was', async () => {
        await chooseLocale('th')
        server.connections = [connectionAt({ status: 'error', statusDetail: 'Key refused.' })]

        await render('/connections')

        expect(container.querySelector('h1')?.textContent).toBe('Connections')
        expect(container.textContent).toContain('ทำงานไม่ได้')
        expect(container.textContent).toContain('Secret')
        expect(container.textContent).toContain('Key refused.')
    })

    it('says in Thai why a connection was refused, at its fields and under the button', async () => {
        await chooseLocale('th')
        manage()
        server.connectorKinds = [GITHUB]
        server.connectionProblem = {
            status: 422,
            body: {
                code: 'validation.failed',
                detail: 'Some settings do not fit GitHub connections.',
                words: { id: 'validation.failed.connection_misfit', params: { kind: 'GitHub' } },
                errors: [
                    {
                        pointer: '/config/appId',
                        code: 'invalid',
                        message: 'App ID: A whole number above 0',
                        words: { id: 'validation.connection.number_whole', params: { label: 'App ID' } }
                    },
                    {
                        pointer: '/secrets/PRIVATE_KEY',
                        code: 'required',
                        message: 'Private key is needed: The .pem file.',
                        words: {
                            message: [
                                { id: 'validation.connection.needed', params: { label: 'Private key' } },
                                { english: 'The .pem file.' }
                            ]
                        }
                    },
                    {
                        pointer: '/config/owner',
                        code: 'unknown_setting',
                        message: 'Not a setting of GitHub connections: use clientId',
                        words: {
                            id: 'validation.connection.unknown_setting',
                            params: { kind: 'GitHub', keys: ['clientId'] }
                        }
                    }
                ]
            }
        }
        await render('/connections/new')
        await type(container.querySelector('input') as HTMLInputElement, 'GitHub (acme)')
        await submit()

        const text = container.textContent ?? ''

        expect(alert()).toContain('การตั้งค่าบางอย่างใช้กับ Connection ของ GitHub ไม่ได้')
        expect(text).toContain('App ID: ใส่จำนวนเต็มที่มากกว่า 0')
        expect(text).toContain('ต้องใส่ Private key The .pem file.')
        // The connector's own sentence is marked as the English it is.
        expect([...container.querySelectorAll('[lang="en"]')].map((each) => each.textContent)).toContain(
            'The .pem file.'
        )
        // One no field shows is still said, under the button.
        expect(text).toContain('/config/owner ไม่ใช่การตั้งค่าของ Connection GitHub ใช้ clientId')

        for (const english of ['Some settings do not fit', 'A whole number', 'is needed', 'Not a setting']) {
            expect(text).not.toContain(english)
        }
    })
})

describe('what a test of a connection found, in Thai', () => {
    const words = {
        message: [{ english: 'GitHub refused it.' }],
        hint: [{ id: 'provider.rate_limited' }]
    }
    const detail = 'GitHub refused it. Wait for the provider’s rate limit to pass, then try again.'
    const advice = 'rate limit'

    it('is said in the list, in the language of the page', async () => {
        await chooseLocale('th')
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [connectionAt({ status: 'error', statusDetail: detail, statusWords: words })]
        await render('/connections')

        const english = () => [...container.querySelectorAll('[lang="en"]')].map((each) => each.textContent)

        // Its own sentence has no id: shown as it is, among the Thai of what to do.
        expect(container.textContent).toContain('GitHub refused it. ')
        expect(container.textContent).not.toContain('Wait for the provider')
        expect(container.textContent).toContain(advice)
        // The English sentence alone is marked, not the Thai beside it.
        expect(english()).toContain('GitHub refused it.')
        expect(english()).not.toContain(detail)
    })

    it('is said under the name on the connection’s own page', async () => {
        await chooseLocale('th')
        server.connections = [connectionAt({ status: 'error', statusDetail: detail, statusWords: words })]
        await render('/connections/c-1')

        expect(container.querySelector('.statusline')?.textContent).toContain(advice)
        expect(container.textContent).not.toContain('Wait for the provider')
    })

    it('is said of each check of a test, and stays English where a sentence has no words', async () => {
        await chooseLocale('th')
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [connectionAt()]
        server.connectionTest = () => ({
            status: 'error',
            checks: [
                {
                    id: 'reach',
                    status: 'fail',
                    message: 'deploy.acme.example answered HTTP 503: it may be down or busy.',
                    words: {
                        id: 'connection_check.http.busy',
                        params: { host: 'deploy.acme.example', status: 503 }
                    }
                },
                { id: 'other', status: 'warn', message: 'Something new.' }
            ],
            checkedAt: '2026-12-11T10:00:00.000Z',
            recorded: true
        })
        await render('/connections/c-1')
        await press('ทดสอบ Connection')

        expect(container.textContent).toContain('deploy.acme.example ตอบ HTTP 503')
        expect([...container.querySelectorAll('[lang="en"]')].map((each) => each.textContent)).toContain(
            'Something new.'
        )
    })
})

describe('what a connector says of its connections, in Thai', () => {
    const named = (help: string, id: string) => ({
        help,
        helpWords: { id: `connection_help.${id}` }
    })
    const connection = GITHUB.connection as NonNullable<ConnectorKindView['connection']>
    const kind: ConnectorKindView = {
        ...GITHUB,
        connection: {
            ...connection,
            fields: [
                {
                    key: 'clientId',
                    label: 'Client ID',
                    type: 'text',
                    ...named('On the App’s page.', 'github.client_id')
                },
                {
                    key: 'hosts',
                    label: 'Hosts',
                    type: 'list',
                    ...named('Leave empty.', 'github.web_url')
                }
            ],
            secrets: [
                {
                    name: 'PRIVATE_KEY',
                    label: 'Private key',
                    ...named('The .pem file.', 'github.private_key')
                }
            ],
            otherSecrets: named('A webhook URL.', 'google_chat.other_secrets'),
            endpoint: named('Not needed to post only.', 'google_chat.endpoint')
        }
    }

    it('is said on the form in Thai, under each field', async () => {
        await chooseLocale('th')
        manage()
        server.connectorKinds = [kind]
        await render('/connections/new')

        const text = container.textContent ?? ''

        expect(text).toContain('อยู่ในหน้าตั้งค่าของ GitHub App ใต้หัวข้อ About')
        expect(text).toContain('ถ้าใช้ github.com ให้เว้นว่าง')
        expect(text).toContain('สร้างได้ที่ท้ายหน้าตั้งค่าของ GitHub App')
        expect(text).toContain('ที่อยู่ webhook แบบ incoming')

        for (const english of ['On the App’s page.', 'Leave empty.', 'The .pem file.', 'A webhook URL.']) {
            expect(text).not.toContain(english)
        }
    })

    it('is said on a connection’s page in Thai, under its address and fields', async () => {
        await chooseLocale('th')
        manage()
        server.connectorKinds = [kind]
        server.connections = [connectionAt({ hookUrl: 'https://grant.example.com/hooks/c-1' })]
        await render('/connections/c-1')

        const text = container.textContent ?? ''

        expect(text).toContain('Connection ที่โพสต์ผ่าน incoming webhook อย่างเดียวไม่ต้องใช้')
        expect(text).toContain('อยู่ในหน้าตั้งค่าของ GitHub App ใต้หัวข้อ About')
        expect(text).toContain('สร้างได้ที่ท้ายหน้าตั้งค่าของ GitHub App')
        expect(text).toContain('ที่อยู่ webhook แบบ incoming')
        expect(text).not.toContain('Not needed to post only.')
    })
})

describe('the help of connections', () => {
    // Once, so that no press waits for the chunk to be made.
    beforeAll(async () => {
        await helpLoader.en()
    })

    const marks = () => [...window.document.querySelectorAll<HTMLElement>('main .helpbtn')]
    const title = () => window.document.querySelector('.helppanel h2')?.textContent
    const press = async (mark: HTMLElement | undefined) => {
        await act(async () => {
            mark?.focus()
            mark?.click()
        })
        await settle()
    }
    const reads = async (headings: string[]) => {
        expect(marks()).toHaveLength(headings.length)
        for (const [at, heading] of headings.entries()) {
            await press(marks()[at])
            expect(title()).toBe(heading)
        }
    }

    it('says what connections are beside the heading of their list', async () => {
        await render('/connections', true)

        await reads(['Connections'])
    })

    it('says what the chosen kind is, and how its secrets are kept, while one is added', async () => {
        manage()
        server.connectorKinds = [GITHUB, CHAT]
        await render('/connections/new', true)

        await reads(['GitHub connection', 'Secrets of a connection'])
        await choose(field('Kind') as HTMLSelectElement, 'google_chat')
        await reads(['Google Chat connection', 'Secrets of a connection'])
    })

    it('says the same of one that is there', async () => {
        manage()
        server.connectorKinds = [GITHUB]
        server.connections = [connectionAt({ status: 'ok' })]
        await render('/connections/c-1', true)

        await reads(['GitHub connection', 'Secrets of a connection'])
    })
})

/** A kind that projects may keep values of their own for. */
const HTTP: ConnectorKindView = {
    kind: 'http',
    name: 'HTTP',
    version: '0.0.0',
    capabilities: ['executor'],
    executorKinds: ['http.request'],
    connection: {
        fields: [{ key: 'baseUrl', label: 'Base URL', help: '', type: 'url', sendsSecrets: ['*'] }],
        secrets: [],
        otherSecrets: { help: 'What actions read.' },
        setup: { kind: 'form' }
    }
}

describe('the values projects keep for a connection', () => {
    const open = async (kind = HTTP) => {
        manage()
        server.connectorKinds = [kind]
        server.connections = [connectionAt({ kind: kind.kind, name: 'Deploy API', config: {}, secrets: [] })]
        await render('/connections/c-1')
    }
    const refusal = (projects: number, values: number) => ({
        status: 409,
        body: {
            code: 'connection.project_secrets',
            detail: 'Nothing was saved.',
            projectSecrets: { projects, values }
        }
    })
    const dialog = () => document.querySelector('dialog')
    const patches = () => sent('PATCH', '/connections/c-1').map((request) => request.body)
    const moved = async () => {
        await type(field('Base URL (optional)') as HTMLInputElement, 'https://moved.example.com')
        await submit()
    }

    it('are removed with a change of address only once the person says so', async () => {
        await open()
        server.connectionProblem = refusal(2, 3)
        await moved()

        expect(dialog()?.textContent).toContain('3 values in 2 projects')
        expect(alert()).toBe('')

        await press('Cancel')
        expect(dialog()).toBeNull()
        expect(patches()).toHaveLength(1)
        expect((field('Base URL (optional)') as HTMLInputElement).value).toBe('https://moved.example.com')

        server.connectionProblem = refusal(2, 3)
        await submit()
        // Another count since: asked again, with what it is now.
        server.connectionProblem = refusal(1, 1)
        await press('Remove them and save')
        expect(patches().at(-1)).toMatchObject({ confirmRemovedProjectSecrets: 3 })
        expect(dialog()?.textContent).toContain('1 value in 1 project.')

        await press('Remove them and save')
        expect(patches().at(-1)).toMatchObject({
            config: { baseUrl: 'https://moved.example.com' },
            confirmRemovedProjectSecrets: 1
        })
        expect(dialog()).toBeNull()
        expect(patches()[0]).not.toHaveProperty('confirmRemovedProjectSecrets')
    })

    const inDialog = (label: string) =>
        [...(dialog()?.querySelectorAll('button') ?? [])].find((each) => each.textContent === label)
    const off = (element?: Element) =>
        (element as HTMLButtonElement | undefined)?.disabled === true ||
        element?.getAttribute('aria-disabled') === 'true'

    it('start each asking on Cancel, one with other numbers too', async () => {
        await open()
        server.connectionProblem = refusal(2, 3)
        await moved()
        expect(document.activeElement).toBe(inDialog('Cancel'))

        const first = dialog()
        inDialog('Remove them and save')?.focus()
        server.connectionProblem = refusal(1, 1)
        await press('Remove them and save')

        // Opened afresh, so that it is read out again as a new question.
        expect(dialog()).not.toBe(first)
        expect(document.activeElement).toBe(inDialog('Cancel'))
        expect(document.activeElement?.closest('dialog')?.textContent).toContain('1 value in 1 project.')
    })

    it('leave the keyboard on Save once they are removed', async () => {
        await open()
        server.connectionProblem = refusal(1, 2)
        await moved()
        inDialog('Remove them and save')?.focus()
        await press('Remove them and save')

        expect(dialog()).toBeNull()
        expect(document.activeElement).toBe(button('Save'))
    })

    it('send what was typed of a secret with the confirmed change, and keep it when not confirmed', async () => {
        await open()
        await press('Add another secret')
        await type(field('Name 1') as HTMLInputElement, 'DEPLOY_TOKEN')
        const value = () => field('Value 1') as HTMLInputElement
        await type(value(), 'typed-again')
        server.connectionProblem = refusal(1, 1)
        await moved()
        await press('Cancel')
        expect(value().value).toBe('typed-again')

        server.connectionProblem = refusal(1, 1)
        await submit()
        await press('Remove them and save')

        expect(patches().at(-1)).toMatchObject({
            secrets: { DEPLOY_TOKEN: 'typed-again' },
            confirmRemovedProjectSecrets: 1
        })
    })

    it('stay while the change is on its way, and take it once', async () => {
        await open()
        server.connectionProblem = refusal(1, 1)
        await moved()
        let release = () => {}
        server.holdConnectionWrite = new Promise<void>((resolve) => {
            release = resolve
        })
        await press('Remove them and save')

        expect(off(inDialog('Remove them and save'))).toBe(true)
        expect(off(inDialog('Cancel'))).toBe(true)
        await act(async () => dialog()?.close())
        await settle()
        expect(dialog()?.open).toBe(true)
        await act(async () => inDialog('Remove them and save')?.click())
        expect(patches()).toHaveLength(2)

        release()
        await settle()
        expect(dialog()).toBeNull()
    })

    it('are asked about no more once the change is refused for another reason, which is said', async () => {
        await open()
        server.connectionProblem = refusal(1, 1)
        await moved()
        server.connectionProblem = {
            status: 409,
            body: { code: 'connection.changed', detail: 'The connection was changed meanwhile.' }
        }
        await press('Remove them and save')

        expect(dialog()).toBeNull()
        expect(alert()).toContain('The connection was changed meanwhile.')
        expect(document.activeElement).toBe(button('Save'))
    })

    it.each<[string, ConnectorKindView, boolean]>([
        ['says', HTTP, true],
        ['does not say', GITHUB, false],
        [
            'says, of a chat whose projects keep webhook URLs,',
            {
                ...CHAT,
                connection: {
                    ...(CHAT.connection as NonNullable<ConnectorKindView['connection']>),
                    keepsAddresses: true
                }
            },
            true
        ],
        ['does not say, of a chat whose projects keep none,', CHAT, false]
    ])('%s before deleting that they go with it', async (_, kind, says) => {
        await open(kind)
        await press('Delete…')

        expect(container.textContent?.includes('Secret values that projects keep')).toBe(says)
        // Told with the buttons that ask, to someone who hears only those.
        for (const label of ['Cancel', 'Delete Deploy API and its secrets']) {
            const by = button(label)?.getAttribute('aria-describedby')
            const told = by ? document.getElementById(by)?.textContent : undefined
            expect(told?.includes('Secret values that projects keep') ?? false).toBe(says)
        }
    })
})
