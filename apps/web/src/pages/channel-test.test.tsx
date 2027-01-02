// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// "Send a test card" on the Channels page (04 §13.1), against a scripted server.
import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProjectSecretConnection, ProjectSecretValue } from '../api.ts'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import {
    button,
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

const chatId = '11111111-1111-4111-8111-111111111111'
const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const releases = {
    id: 'releases',
    name: 'Releases',
    kind: 'google_chat',
    connection: chatId,
    target: 'spaces/AAAA'
}
const oncall = { ...releases, id: 'oncall', name: 'On call', mode: 'webhook', target: 'ONCALL_HOOK' }
const chat = connectionAt({
    id: chatId,
    kind: 'google_chat',
    kindName: 'Google Chat',
    name: 'Acme Chat',
    status: 'ok'
})
const withChannels = (channels: unknown[], rest: Record<string, unknown> = {}) => ({
    ...starter,
    channels,
    ...rest
})
const guarded = { environments: [{ id: 'production', name: 'Production', protected: true }] }

async function open(document: unknown, connections = [chat]) {
    server.connectorKinds = [
        {
            kind: 'google_chat',
            name: 'Google Chat',
            version: '0.0.0',
            capabilities: ['notifier'],
            executorKinds: [],
            executors: [],
            connection: null
        }
    ]
    server.connections = connections
    server.draft = draftAt(1, document)
    await render('/projects/web/configure/channels')
    await settle()
}

const named = (name: string) =>
    window.document.querySelector<HTMLButtonElement>(`button[aria-label="Send a test card to ${name}"]`)
const cell = (name: string) =>
    [...window.document.querySelectorAll('tbody tr')]
        .find((row) => row.querySelector('th .ledger__free')?.firstChild?.textContent === name)
        ?.querySelector('.channels__test')
const said = (name = 'Releases') => cell(name)?.querySelector('[role="status"]')?.textContent
const tests = () => sent('POST', '/test')

async function click(element: HTMLElement | null | undefined) {
    await act(async () => element?.click())
    await settle()
}

const press = (name = 'Releases') => click(named(name))

/** Changes which channel gets what no route takes: a choice, which is saved at once. */
async function chooseDefault(id: string) {
    const select = window.document.querySelector<HTMLSelectElement>('.channels__default select')

    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, id)
        select?.dispatchEvent(new Event('change', { bubbles: true }))
    })
}

/** Types `value` over the box of the open form that holds `held`. */
async function write(held: string, value: string) {
    const box = [...window.document.querySelectorAll<HTMLInputElement>('dialog input')].find(
        (input) => input.value === held
    )
    if (!box) throw new Error(`no box holds ${held}`)
    await type(box, value)
}

/** What is published, beside the draft the page opens. */
function publish(document: unknown) {
    const publishedAt = '2026-12-11T09:00:00.000Z'
    server.published = { revisionId: 'r-0', number: 1, publishedAt, document: asPublished(document) }
}

const answer = (status: number, body: unknown) => () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

afterEach(async () => {
    await chooseLocale('en', false)
})

describe('sending a test card from a channel’s row', () => {
    it('has a button named with its channel, which posts once and says what became of it', async () => {
        let release = () => {}
        const waits = new Promise<void>((resolve) => {
            release = resolve
        })
        const body = { outcome: 'sent', message: 'The card was sent. Look for it in the chat.' }
        server.channelTest = () => waits.then(answer(200, body))
        await open(withChannels([releases]))

        await press()
        expect([said(), named('Releases')?.getAttribute('aria-busy')]).toEqual([
            'Sending a test card',
            'true'
        ])
        await press()
        expect(tests().map((request) => request.url)).toEqual(['/api/v1/projects/web/channels/releases/test'])
        release()
        await settle()

        expect(said()).toBe('The card was sent. Look for it in the chat.')
        expect(named('Releases')?.getAttribute('aria-busy')).toBeNull()
    })

    it('posts once where it is pressed twice before the page has drawn it busy', async () => {
        await open(withChannels([releases]))

        await act(async () => {
            named('Releases')?.click()
            named('Releases')?.click()
        })
        await settle()

        expect(tests()).toHaveLength(1)
    })

    it('saves what waits before it asks, so that what is on the screen is tested', async () => {
        await open(withChannels([releases]))
        let release = () => {}
        server.holdSave = new Promise<void>((resolve) => {
            release = resolve
        })

        await chooseDefault('releases')
        await press()
        expect(tests()).toEqual([])
        release()
        await settle()

        const asked = server.requests.filter((request) => request.method !== 'GET')
        expect(asked.map((request) => request.method)).toEqual(['PUT', 'POST'])
        expect(said()).toContain('The card was sent')
    })

    it('stops where the draft cannot be saved, and says so', async () => {
        await open(withChannels([releases]))
        let fail = (_: Error) => {}
        server.holdSave = new Promise<void>((_, reject) => {
            fail = reject
        })

        await chooseDefault('releases')
        await press()
        await act(async () => fail(new TypeError('offline')))
        await settle()

        expect(said()).toBe(
            'The draft is not saved, so no test card was sent. Send the test once your changes are saved.'
        )
        expect(tests()).toEqual([])

        await click(button('Retry'))

        expect(said()).toBe('')
    })

    it('drops what was said as it is pressed again', async () => {
        await open(withChannels([releases]))
        await press()
        server.channelTest = () => new Promise<Response>(() => {})

        await press()

        expect(said()).toBe('Sending a test card')
    })

    it('keeps what became of a channel changed while its save was waited for', async () => {
        await open(withChannels([releases]))
        let release = () => {}
        server.holdSave = new Promise<void>((resolve) => {
            release = resolve
        })
        await chooseDefault('releases')
        await press()

        await click(window.document.querySelector<HTMLElement>('button[aria-label="Change Releases"]'))
        await write('Releases', 'Ship room')
        await click(button('Save'))
        release()
        await settle()

        expect(said('Ship room')).toBe('The card was sent. Look for it in the chat.')
    })

    it.each([
        [
            { outcome: 'failed', message: 'Google Chat is limiting requests.', retryAfterSeconds: 30 },
            'Failed. Google Chat is limiting requests. Try again in 30 seconds.'
        ],
        [
            { outcome: 'failed', message: 'Refused.', hint: 'Create a webhook again.' },
            'Failed. Refused. Create a webhook again.'
        ],
        [
            {
                outcome: 'unknown',
                message: 'Grant does not know whether the card arrived.',
                hint: 'Look in the chat before you send another.'
            },
            'Grant does not know whether the card arrived. Look in the chat before you send another.'
        ]
    ])('says of an answer what the server said: %o', async (body, words) => {
        server.channelTest = answer(200, body)
        await open(withChannels([releases]))

        await press()

        expect(said()).toBe(words)
    })

    it('says a refusal as the server words it', async () => {
        const detail = 'A test card is being sent to channel releases. Wait for it, then look in the chat.'
        server.channelTest = answer(409, { code: 'channel.test_running', title: 'Busy', detail })
        await open(withChannels([releases]))

        await press()

        expect(cell('Releases')?.querySelector('[role="alert"]')?.textContent).toContain(detail)
        expect(said()).toBe('')
    })

    it.each([
        ['a server error', answer(502, { code: 'internal', detail: 'Bad gateway.' })],
        ['no answer', () => Promise.reject(new TypeError('offline'))]
    ])('does not say it failed after %s', async (_, reply) => {
        server.channelTest = reply
        await open(withChannels([releases]))

        await press()

        expect(said()).toBe(
            'Grant did not answer, so it is not known whether the card was sent. Look in the chat before you send another.'
        )
    })

    it('is not pressed again once the session is found to work in another organization', async () => {
        server.channelTest = () => {
            server.working = 'other'
            return answer(409, { code: 'auth.organization_changed', detail: 'Switch back.' })()
        }
        await open(withChannels([releases]))

        await press()

        expect(named('Releases')?.disabled).toBe(true)
        expect(cell('Releases')?.querySelector('[role="alert"]')).not.toBeNull()
    })

    it('keeps what was said until the channel changes, and of that channel only', async () => {
        await open(withChannels([releases, { ...releases, id: 'builds', name: 'Builds' }]))

        await press()
        expect([said('Releases'), said('Builds')]).toEqual([
            'The card was sent. Look for it in the chat.',
            ''
        ])
        await chooseDefault('builds')
        await settle()
        expect(said('Releases')).toContain('The card was sent')

        await click(window.document.querySelector<HTMLElement>('button[aria-label="Change Releases"]'))
        await write('Releases', 'Ship room')
        await click(button('Save'))

        expect(said('Ship room')).toBe('')
    })
})

describe('where no test card is offered', () => {
    it.each([
        ['to who may not configure', () => (server.permissions = [])],
        ['of an archived project', () => Object.assign(server.projects[0] as object, { archived: true })]
    ])('%s', async (_, arrange) => {
        arrange()
        publish(withChannels([releases]))
        await open(withChannels([releases]))

        expect(window.document.querySelector('main')?.textContent).toContain('Releases')
        expect(window.document.querySelector('.channels__test')).toBeNull()
    })

    it('to a channel whose row says nothing reaches it', async () => {
        await open(withChannels([releases]), [{ ...chat, status: 'disabled' }])

        expect(window.document.querySelector('main')?.textContent).toContain('Releases')
        expect(window.document.querySelector('.channels__test')).toBeNull()
    })

    it.each([
        ['a URL', 'https://hooks.example.test/T0/SECRETKEY'],
        ['a token alone', 'AbC-SECRETKEY']
    ])('to an app channel whose target is %s, which its row says how to mend', async (_, target) => {
        await open(withChannels([{ ...releases, target }]))

        expect(named('Releases')).toBeNull()
        expect(cell('Releases')?.textContent).toBe('')
        expect(window.document.body.innerHTML).not.toContain('SECRETKEY')
    })

    it('to a channel of a protected project until it posts where it is published to', async () => {
        const live = withChannels([releases], guarded)
        publish(live)
        await open(asPublished(live))
        expect(named('Releases')).not.toBeNull()

        await click(window.document.querySelector<HTMLElement>('button[aria-label="Change Releases"]'))
        await write('spaces/AAAA', 'spaces/BBBB')
        await click(button('Save'))

        expect(named('Releases')).toBeNull()
        expect(cell('Releases')?.textContent).toBe(
            'Publish this channel to send it a test card: the project has a protected environment.'
        )
    })
})

describe('a webhook channel', () => {
    const hooks: ProjectSecretConnection = {
        id: chatId,
        name: 'Acme Chat',
        keeps: 'address',
        address: null,
        rowVersion: 1,
        secrets: ['SERVICE_ACCOUNT_KEY'],
        allowed: true,
        change: 'protected'
    }
    const keeping = (over: Partial<ProjectSecretConnection> = {}, names: string[] = []) => {
        const items = names.map((name) => ({
            id: 'v-1',
            connectionId: chatId,
            name,
            version: 1,
            fingerprint: 'beefbeef',
            updatedAt: '2026-12-11T09:00:00.000Z',
            updatedBy: null,
            updatedByName: null,
            updatedByEmail: null
        }))
        server.projectSecrets = { items, connections: [{ ...hooks, ...over }], places: [] }
    }
    const link = () => cell('On call')?.querySelector('a[href*="/configure/variables"]')
    const value = () => (server.projectSecrets?.items ?? [])[0] as ProjectSecretValue

    it.each([
        ['the project', () => keeping({}, ['ONCALL_HOOK'])],
        ['the connection', () => keeping({ secrets: ['ONCALL_HOOK'] })],
        ['nobody can tell of', () => (server.projectSecrets = null)]
    ])('is offered a test where its address is kept by %s', async (_, arrange) => {
        arrange()
        await open(withChannels([oncall]))

        expect(named('On call')).not.toBeNull()
    })

    it('says nothing of an address, and offers nothing, until it is known', async () => {
        keeping()
        let release = () => {}
        server.holdProjectSecrets = new Promise<void>((resolve) => {
            release = resolve
        })
        await open(withChannels([oncall]))

        expect([named('On call'), cell('On call')?.textContent]).toEqual([null, ''])
        release()
        await settle()
        expect(cell('On call')?.textContent).toContain('No webhook URL is kept under ONCALL_HOOK')
    })

    it('with no address says who can set one, to who cannot', async () => {
        keeping()
        await open(withChannels([oncall]))

        expect(named('On call')).toBeNull()
        expect(cell('On call')?.textContent).toContain('A project admin, or an owner or admin')
        expect(link()).toBeNull()
    })

    it.each(['allowed', 'step_up'] as const)('with no address links who may set it (%s)', async (change) => {
        keeping({ change })
        await open(withChannels([oncall]))

        expect(named('On call')).toBeNull()
        expect(cell('On call')?.textContent).toContain('No webhook URL is kept under ONCALL_HOOK')
        expect(link()?.textContent).toBe('Set the URL of ONCALL_HOOK')
    })

    it.each([
        'SERVICE_ACCOUNT_KEY',
        'https://chat.googleapis.com/v1/spaces/A/messages?key=k&token=t',
        'not a name'
    ])('whose target names no secret is not offered one: %s', async (target) => {
        keeping()
        await open(withChannels([{ ...oncall, target }]))

        expect(named('On call')).toBeNull()
        expect(cell('On call')?.textContent).toContain('Give the channel the name of a secret')
    })

    it('is offered a test where its connection is not told to keep addresses of projects', async () => {
        keeping({ keeps: 'value' })
        await open(withChannels([oncall]))

        expect(named('On call')).not.toBeNull()
    })

    it('has no address for another connection’s value of the name', async () => {
        keeping({}, ['ONCALL_HOOK'])
        value().connectionId = '22222222-2222-4222-8222-222222222222'
        await open(withChannels([oncall]))

        expect(named('On call')).toBeNull()
    })

    it('knows its connection however the id is written', async () => {
        const id = 'abcdefab-1111-4111-8111-abcdefabcdef'
        keeping({ id })
        await open(withChannels([{ ...oncall, connection: id.toUpperCase() }]), [{ ...chat, id }])

        expect(named('On call')).toBeNull()
        expect(cell('On call')?.textContent).toContain('No webhook URL is kept under ONCALL_HOOK')
    })

    it('says it in Thai', async () => {
        keeping()
        await chooseLocale('th', false)
        await open(withChannels([oncall, releases]))

        expect(cell('On call')?.textContent).toContain('ผู้ที่ตั้งได้ในหน้า Secrets คือผู้ดูแลโปรเจกต์')
        expect(
            window.document.querySelector('button[aria-label="ส่งการ์ดทดสอบ ไปที่ Releases"]')?.textContent
        ).toBe('ส่งการ์ดทดสอบ')
    })
})
