// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Adding and changing a channel, and choosing the default one, against a scripted server.
import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import type { ConnectorKindView, ProjectSecretConnection } from '../api.ts'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import {
    connectionAt,
    draftAt,
    render,
    scriptedPages,
    sent,
    server,
    settle,
    type
} from './project-pages.fixtures.tsx'
import { asPublished } from './published.fixtures.ts'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const chatId = '11111111-1111-4111-8111-111111111111'
const releases = {
    id: 'releases',
    name: 'Releases',
    kind: 'google_chat',
    connection: chatId,
    target: 'spaces/AAAA'
}
const chatKind: ConnectorKindView = {
    kind: 'google_chat',
    name: 'Google Chat',
    version: '0.0.0',
    capabilities: ['notifier', 'inbound'],
    executorKinds: [],
    executors: [],
    connection: null
}
const secret = (name: string) => ({
    name,
    version: 1,
    fingerprint: 'f'.repeat(8),
    updatedAt: '2026-12-11T09:00:00.000Z'
})
const chat = connectionAt({
    id: chatId,
    kind: 'google_chat',
    kindName: 'Google Chat',
    name: 'Acme Chat',
    status: 'ok',
    secrets: [secret('SERVICE_ACCOUNT_KEY'), secret('RELEASE_HOOK_URL')]
})

const withChannels = (channels: unknown, rest: Record<string, unknown> = {}) => ({
    ...starter,
    channels,
    ...rest
})
const open = async (document: unknown, connections = [chat]) => {
    server.connectorKinds = [chatKind]
    server.connections = connections
    server.draft = draftAt(1, document)
    await render('/projects/web/configure/channels')
}

const main = () => window.document.querySelector('main')?.textContent ?? ''
const dialog = () => window.document.querySelector('dialog')
const button = (name: string) =>
    [...window.document.querySelectorAll('button')].find(
        (each) => (each.getAttribute('aria-label') ?? each.textContent) === name
    )
const click = async (name: string) => {
    const target = button(name)
    if (!target) throw new Error(`No button "${name}" in: ${window.document.body.textContent}`)
    await act(async () => target.click())
    await settle()
}
const control = <T extends HTMLElement = HTMLInputElement>(label: string) => {
    const found = [...window.document.querySelectorAll('label')].find((each) => each.textContent === label)
    if (!found) throw new Error(`No control "${label}" in: ${window.document.body.textContent}`)

    return (found.htmlFor ? window.document.getElementById(found.htmlFor) : found.querySelector('input')) as T
}
const choose = async (label: string, value: string) => {
    const select = control<HTMLSelectElement>(label)
    await act(async () => {
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
}
const pick = async (label: string) => {
    await act(async () => control(label).click())
}
const written = () =>
    (sent('PUT', '/draft').at(-1)?.body as { document: Record<string, unknown> } | undefined)?.document
const channels = () => written()?.channels as Record<string, unknown>[] | undefined

afterEach(async () => {
    await chooseLocale('en', false)
})

describe('adding a channel', () => {
    it('writes what was said and nothing that holds by itself', async () => {
        await open(asPublished(starter))
        await click('Add a channel')
        await type(control('Name'), 'Release room')
        await choose('Connection', chatId)
        await type(control('Space'), ' spaces/BBBB ')
        await click('Add the channel')

        expect(dialog()).toBeNull()
        expect(channels()).toEqual([
            {
                id: 'release-room',
                name: 'Release room',
                kind: 'google_chat',
                connection: chatId,
                target: 'spaces/BBBB'
            }
        ])
        expect(() => asPublished(written())).not.toThrow()
        expect(main()).toContain('Space spaces/BBBB')
    })

    it('posts through a webhook by the name of a secret, never by its URL', async () => {
        await open(withChannels([]))
        await click('Add a channel')
        await type(control('Name'), 'Hook')
        await choose('Connection', chatId)
        await pick('Through an incoming webhook')
        const box = control('Secret that holds the webhook URL')

        const names = window.document.getElementById(box.getAttribute('list') as string)
        expect([...(names?.querySelectorAll('option') ?? [])].map((each) => each.value)).toEqual([
            'RELEASE_HOOK_URL'
        ])
        await type(box, 'https://chat.googleapis.com/v1/spaces/A/messages?key=k&token=t')
        await click('Add the channel')
        expect(dialog()?.textContent).toContain('This is a URL')
        expect(sent('PUT', '/draft')).toHaveLength(0)

        await type(box, 'RELEASE_HOOK_URL')
        await type(control('Time zone of its cards'), 'Asia/Bangkok')
        await choose('Language of its cards', 'th')
        await click('Add the channel')
        expect(channels()?.[0]).toEqual({
            id: 'hook',
            name: 'Hook',
            kind: 'google_chat',
            connection: chatId,
            target: 'RELEASE_HOOK_URL',
            mode: 'webhook',
            locale: 'th',
            timezone: 'Asia/Bangkok'
        })
    })

    it('says what is missing, and takes nothing until it is there', async () => {
        await open(withChannels([releases]))
        await click('Add a channel')
        await click('Add the channel')

        expect(dialog()?.textContent).toContain('Give it a name.')
        expect(dialog()?.textContent).toContain('Choose the connection it posts through.')
        expect(dialog()?.textContent).toContain('Say where it posts.')
        await type(control('Name'), 'releases')
        await choose('Connection', chatId)
        await type(control('Space'), 'the release room')
        expect(dialog()?.textContent).toContain('Another channel has this name.')
        expect(dialog()?.textContent).toContain('A space’s name starts with spaces/')
        expect(sent('PUT', '/draft')).toHaveLength(0)
    })

    it('keeps a space and a secret apart when the way of posting is tried and left', async () => {
        await open(withChannels([releases]))
        await click('Change Releases')
        await pick('Through an incoming webhook')
        expect(control('Secret that holds the webhook URL').value).toBe('')
        await type(control('Secret that holds the webhook URL'), 'HOOK')
        await pick('As the Chat app')
        expect(control('Space').value).toBe('spaces/AAAA')
        await pick('Through an incoming webhook')
        expect(control('Secret that holds the webhook URL').value).toBe('HOOK')
    })

    it('says so where no connection can post', async () => {
        await open(withChannels([]), [])
        await click('Add a channel')

        expect(dialog()?.textContent).toContain('No connection of this organization can post cards yet.')
        expect(dialog()?.querySelector('a[href="/connections/new"]')).not.toBeNull()
    })
})

describe('changing a channel', () => {
    it('writes only what was changed', async () => {
        await open(asPublished(withChannels([releases])))
        await click('Change Releases')
        await type(control('Name'), 'Ship room')
        await click('Save')

        expect(channels()?.[0]).toEqual({ ...releases, name: 'Ship room', locale: 'en' })
    })

    it('leaves a kind nothing sends to as it is', async () => {
        const slack = { id: 's', name: 'Old room', kind: 'slack', connection: chatId, target: 'C0123' }
        await open(withChannels([slack]))
        await click('Change Old room')
        await type(control('Name'), 'New room')
        await click('Save')

        expect(channels()?.[0]).toEqual({ ...slack, name: 'New room' })
    })

    it('is not held up by a target written elsewhere that it was not asked about', async () => {
        const odd = { ...releases, target: 'the room' }
        await open(withChannels([odd]))
        await click('Change Releases')
        await type(control('Name'), 'Ship room')
        await click('Save')

        expect(channels()?.[0]).toEqual({ ...odd, name: 'Ship room' })
    })
})

describe('a URL as a target', () => {
    const url = 'https://hooks.example.test/services/T0/SECRETKEY'

    const ofName = 'This is a URL, and a webhook’s URL holds its own key.'
    const ofSpace = 'This is a URL, which may hold a key.'
    const ofOther = 'This holds a URL or a part of one'

    it.each([
        ['a webhook channel', { kind: 'webhook' }, 'Secret that holds the webhook URL', ofName],
        ['a Slack channel left as the app', { kind: 'slack' }, 'Target', ofOther],
        ['a Google Chat space', { kind: 'google_chat' }, 'Space', ofSpace]
    ])('is taken by %s in no way', async (_, more, label, says) => {
        await open(withChannels([{ ...releases, target: 'RELEASE_HOOK_URL', ...more }]))
        await click('Change Releases')
        await type(control(label), url)
        await click('Save')

        expect(dialog()?.textContent).toContain(says)
        // Nothing of it was saved, so there is nothing to replace in the chat.
        expect(dialog()?.textContent).not.toContain('replace that webhook')
        expect(sent('PUT', '/draft')).toHaveLength(0)
    })

    it('is not shown where one is written, and another takes its place', async () => {
        await open(withChannels([{ ...releases, target: url }]))
        await click('Change Releases')
        const box = control('Space')

        expect(box.value).toBe('')
        expect(box.placeholder).toBe('A URL')
        expect(dialog()?.textContent).toContain(ofSpace)
        expect(dialog()?.textContent).toContain('replace that webhook in the chat')
        expect(window.document.body.innerHTML).not.toContain('SECRETKEY')

        // Tried another way of posting and left, it is still there and still not shown.
        await pick('Through an incoming webhook')
        await pick('As the Chat app')
        expect(control('Space').value).toBe('')

        await type(control('Space'), 'spaces/NEW')
        await click('Save')
        expect(channels()).toEqual([{ ...releases, target: 'spaces/NEW' }])
    })

    it('stays where its box is typed in and emptied again, and does not hold up a new name', async () => {
        await open(withChannels([{ ...releases, target: url }]))
        await click('Change Releases')
        await type(control('Space'), 'spaces/N')
        await type(control('Space'), '')

        expect(control('Space').placeholder).toBe('A URL')
        await type(control('Name'), 'Releases too')
        await click('Save')
        expect(channels()).toEqual([{ ...releases, name: 'Releases too', target: url }])
    })
})

describe('a target that is not what the channel takes', () => {
    const room = { ...releases, mode: 'webhook', target: 'AbC-SECRETKEY' }

    it('is not put in the box, and stays where only the name is changed', async () => {
        await open(withChannels([room]))
        await click('Change Releases')
        const box = control('Secret that holds the webhook URL')

        expect([box.value, box.placeholder]).toEqual(['', 'Not shown'])
        expect(dialog()?.textContent).toContain('What is written is not a secret’s name')
        expect(window.document.body.innerHTML).not.toContain('SECRETKEY')

        await type(box, 'x')
        await type(box, '')
        await type(control('Name'), 'Releases too')
        await click('Save')
        expect(channels()).toEqual([{ ...room, name: 'Releases too' }])
    })

    it('gives way to a name', async () => {
        await open(withChannels([room]))
        await click('Change Releases')
        await type(control('Secret that holds the webhook URL'), 'RELEASE_HOOK_URL')
        await click('Save')

        expect(channels()).toEqual([{ ...room, target: 'RELEASE_HOOK_URL' }])
    })
})

describe('a save the server refuses for a target', () => {
    const refusal = {
        status: 422,
        body: {
            code: 'config.target_refused',
            detail: 'Nothing was saved. Write the target of each channel listed in errors.',
            errors: [
                {
                    code: 'CFG-611',
                    severity: 'error',
                    path: 'channels[releases].target',
                    pointer: ['channels', 0, 'target'],
                    message: 'The target holds a URL.',
                    words: { id: 'CFG-611.url' }
                }
            ]
        }
    }
    const rename = async (from: string, to: string) => {
        await click(`Change ${from}`)
        await type(control('Name'), to)
        await click('Save')
    }

    it('is said at its place, keeps what was written, and goes once it is changed', async () => {
        await open(withChannels([releases]))
        server.once = refusal

        await rename('Releases', 'Release room')

        expect(main()).toContain('Couldn’t save: A channel’s target is not accepted, as listed here.')
        // The API’s own sentence is not for someone at the dashboard.
        expect(main()).not.toContain('listed in errors')
        expect(main()).not.toContain('Retrying')
        expect(main()).toContain('channels[releases].target')
        const row = [...window.document.querySelectorAll('tbody tr')][0]
        expect(row?.textContent).toContain('Release room')
        expect(row?.querySelector('th .fault')?.textContent).toContain('The target holds a URL')
        expect(sent('PUT', '/draft')).toHaveLength(1)

        await rename('Release room', 'Release team')

        expect(sent('PUT', '/draft')).toHaveLength(2)
        expect(main()).not.toContain('Couldn’t save')
        expect(main()).not.toContain('channels[releases].target')
    })

    it('is said in Thai', async () => {
        await chooseLocale('th')
        await open(withChannels([{ ...releases, name: 'Releases' }]))
        server.once = refusal

        await click('แก้ไข Releases')
        await type(control('ชื่อ'), 'Release room')
        await click('บันทึก')

        expect(main()).toContain('ปลายทางของ Channel ใช้ไม่ได้')
        expect(main()).toContain('ปลายทางมี URL เขียนไว้')
    })
})

describe('what was written, chosen again', () => {
    const save = async () => {
        await click('Save')
        return channels()
    }
    const offered = () =>
        [...control<HTMLSelectElement>('Connection').options].map((option) => option.textContent)

    it('is no connection, with the kind it had', async () => {
        const slack = { id: 's', name: 'Slack one', kind: 'slack', target: 'C0123' }
        await open(withChannels([slack]))
        await click('Change Slack one')
        await choose('Connection', chatId)
        await choose('Connection', '')
        expect(offered()).toEqual(['No connection', 'Acme Chat'])

        expect(await save()).toBeUndefined()
    })

    it('is a connection that is not there', async () => {
        const gone = { ...releases, connection: '33333333-3333-4333-8333-333333333333', kind: 'slack' }
        await open(withChannels([gone]))
        await click('Change Releases')
        await choose('Connection', chatId)
        expect(offered()).toEqual(['Acme Chat', 'A connection that is not there'])
        await choose('Connection', gone.connection)

        expect(await save()).toBeUndefined()
    })

    it('is a language the page does not offer', async () => {
        await open(withChannels([{ ...releases, locale: 'de' }]))
        await click('Change Releases')
        await choose('Language of its cards', 'en')
        await choose('Language of its cards', 'de')

        expect(await save()).toBeUndefined()
    })
})

describe('the default channel', () => {
    it('is chosen, and unchosen as published writes it', async () => {
        const document = asPublished(withChannels([releases]))
        server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }
        await open(document)
        await choose('Anything else goes to', 'releases')
        await settle()
        expect(written()?.project).toMatchObject({ defaultChannel: 'releases' })

        await choose('Anything else goes to', '')
        await settle()
        expect(written()?.project).toMatchObject({ defaultChannel: null })
    })

    it('shows a default that is no channel', async () => {
        await open(
            withChannels([releases], { project: { ...(starter.project as object), defaultChannel: 'gone' } })
        )

        const select = control<HTMLSelectElement>('Anything else goes to')
        expect(select.value).toBe('gone')
        expect(select.selectedOptions[0]?.textContent).toBe('gone, which is not a channel')
    })

    it('can be read and not changed by someone who may only look', async () => {
        server.permissions = []
        server.published = {
            revisionId: 'r-0',
            number: 1,
            publishedAt: '2026-12-01T10:00:00.000Z',
            document: asPublished(withChannels([releases]))
        }
        server.connectorKinds = [chatKind]
        server.connections = [chat]
        await render('/projects/web/configure/channels')

        expect(control<HTMLSelectElement>('Anything else goes to').disabled).toBe(true)
        expect(button('Add a channel')).toBeUndefined()
        expect(button('Change Releases')).toBeUndefined()
    })
})

describe('the webhook URL kept under the name a channel writes', () => {
    const NAME = 'Secret that holds the webhook URL'
    const HOOKS: ProjectSecretConnection = {
        id: chatId,
        name: 'Acme Chat',
        keeps: 'address',
        address: null,
        rowVersion: 1,
        secrets: ['SERVICE_ACCOUNT_KEY', 'RELEASE_HOOK_URL'],
        allowed: true
    }
    const VALUE = {
        id: 'v-1',
        connectionId: chatId,
        name: 'TEAM_HOOK',
        version: 1,
        fingerprint: 'beefbeef',
        updatedAt: '2026-12-11T09:00:00.000Z',
        updatedBy: 'u-2',
        updatedByName: 'Kim',
        updatedByEmail: null
    }
    const keeping = (over: Partial<ProjectSecretConnection> = {}) => {
        server.projectSecrets = { items: [VALUE], connections: [{ ...HOOKS, ...over }], places: [] }
    }
    const adding = async () => {
        await open(withChannels([]))
        await click('Add a channel')
        await type(control('Name'), 'Hook')
        await choose('Connection', chatId)
        await pick('Through an incoming webhook')
        await settle()
    }
    const said = () => dialog()?.querySelector('[role="status"]')?.textContent ?? ''
    const link = () => dialog()?.querySelector<HTMLAnchorElement>('a[href*="/configure/variables"]')
    const suggested = () => {
        const list = window.document.getElementById(control(NAME).getAttribute('list') as string)

        return [...(list?.querySelectorAll('option') ?? [])].map((each) => each.value)
    }

    /** A name written and left, as a person goes on to the next thing. */
    const enter = async (name: string, label = NAME) => {
        await type(control(label), name)
        await act(async () => {
            control(label).focus()
            control(label).blur()
        })
    }

    it('is not one the project keeps where it keeps it for another connection', async () => {
        const other = '22222222-2222-4222-8222-222222222222'
        server.projectSecrets = {
            items: [{ ...VALUE, connectionId: other }],
            connections: [HOOKS, { ...HOOKS, id: other, name: 'Other chat' }],
            places: []
        }
        await adding()
        await enter('TEAM_HOOK')

        expect(said()).toContain('No webhook URL is kept under this name yet.')
        expect(suggested()).not.toContain('TEAM_HOOK')
    })

    it('is said once the name is finished, and in a place that was there before it', async () => {
        keeping()
        await adding()
        const region = dialog()?.querySelector('[role="status"]')

        expect(region?.textContent).toBe('')
        await type(control(NAME), 'N')
        expect(said()).toBe('')
        await enter('NEW_HOOK')
        expect(said()).toContain('No webhook URL is kept under this name yet.')
        expect(dialog()?.querySelector('[role="status"]')).toBe(region)
        await type(control(NAME), 'NEW_HOOK_2')
        expect(said()).toBe('')
    })

    it.each(['Add the channel', 'Cancel'])('leaves the focus in the box when %s is pressed', async (name) => {
        keeping()
        await adding()
        const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true })

        button(name)?.dispatchEvent(press)

        expect(press.defaultPrevented).toBe(true)
    })

    it('is said to lead nowhere through a connection that is turned off', async () => {
        keeping()
        await open(withChannels([]), [{ ...chat, status: 'disabled' }])
        await click('Add a channel')
        await choose('Connection', chatId)
        await pick('Through an incoming webhook')
        await settle()
        await enter('TEAM_HOOK')

        expect(said()).toBe(
            'This project keeps a webhook URL under this name. Acme Chat is turned off, so no card is sent through it until it is turned on again.'
        )
    })

    it('is suggested by the names the connection and the project keep', async () => {
        keeping()
        await adding()

        expect(suggested()).toEqual(['RELEASE_HOOK_URL', 'TEAM_HOOK'])
        expect(said()).toBe('')
    })

    it.each<[string, string, string]>([
        ['the project', 'TEAM_HOOK', 'This project keeps a webhook URL under this name.'],
        ['the connection', 'RELEASE_HOOK_URL', 'Acme Chat keeps a webhook URL under this name.']
    ])('is said to be kept by %s', async (_, name, words) => {
        keeping()
        await adding()
        await enter(name)

        expect(said()).toBe(words)
        expect(link()).toBeNull()
    })

    it('can be set after: the channel is saved, and the Secrets page linked at the name', async () => {
        keeping()
        await adding()
        await enter(' NEW_HOOK ')

        expect(said()).toContain('No webhook URL is kept under this name yet. You can save the channel now.')
        expect(said()).toContain('A project admin, or an owner or admin of the organization, sets the URL')
        expect(link()?.textContent).toBe('Set the URL of NEW_HOOK')
        expect(link()?.getAttribute('href')).toBe(
            `/projects/web/configure/variables?secret=NEW_HOOK&connection=${chatId}`
        )
        expect(link()?.target).toBe('_blank')
        await click('Add the channel')

        expect(dialog()).toBeNull()
        expect(channels()?.[0]?.target).toBe('NEW_HOOK')
    })

    it('is not spoken of for what is no name, or is a secret of the connector’s own', async () => {
        keeping()
        await adding()

        for (const typed of ['new_hook', 'SERVICE_ACCOUNT_KEY']) {
            await enter(typed)
            expect(said()).toBe('')
        }
    })

    it.each<[string, () => void]>([
        ['the project may no longer use the connection', () => keeping({ allowed: false })],
        ['the list does not tell of the connection', () => keeping({ id: 'another' })],
        ['what projects keep for it is no address', () => keeping({ keeps: 'value' })],
        ['the person is not told of any', () => (server.projectSecrets = null)]
    ])('is not spoken of where %s', async (_, given) => {
        given()
        await adding()
        await enter('NEW_HOOK')

        expect(said()).toBe('')
        expect(link()).toBeNull()
    })

    it('is not read while the channel posts as the app', async () => {
        keeping()
        await open(withChannels([]))
        await click('Add a channel')
        await choose('Connection', chatId)

        expect(sent('GET', '/secrets')).toEqual([])
    })

    it('is said in Thai', async () => {
        keeping()
        await chooseLocale('th')
        await open(withChannels([releases]))
        await click('แก้ไข Releases')
        await pick('ผ่าน incoming webhook')
        await settle()
        await enter('NEW_HOOK', 'secret ที่เก็บที่อยู่ webhook')

        expect(said()).toContain('ยังไม่มีที่อยู่ webhook เก็บไว้ด้วยชื่อนี้')
        expect(link()?.textContent).toBe('ตั้งที่อยู่ของ NEW_HOOK')
    })
})
