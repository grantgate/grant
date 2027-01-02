// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// The channels of a project (04 §13.1) against a scripted server.
import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import type { ConnectorKindView } from '../api.ts'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import {
    connectionAt,
    draftAt,
    render,
    scriptedPages,
    sent,
    server,
    settle
} from './project-pages.fixtures.tsx'
import { asPublished } from './published.fixtures.ts'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const chatId = '11111111-1111-4111-8111-111111111111'
const otherId = '22222222-2222-4222-8222-222222222222'
const releases = {
    id: 'releases',
    name: 'Releases',
    kind: 'google_chat',
    connection: chatId,
    target: 'spaces/AAAA'
}
const oncall = {
    id: 'oncall',
    name: 'On call',
    kind: 'google_chat',
    connection: chatId,
    mode: 'webhook',
    target: 'ONCALL_HOOK',
    locale: 'th',
    timezone: 'Asia/Bangkok'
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
const githubKind: ConnectorKindView = {
    ...chatKind,
    kind: 'github',
    name: 'GitHub',
    capabilities: ['scm', 'executor']
}
const chat = connectionAt({
    id: chatId,
    kind: 'google_chat',
    kindName: 'Google Chat',
    name: 'Acme Chat',
    status: 'ok'
})

const withChannels = (channels: unknown, rest: Record<string, unknown> = {}) => ({
    ...starter,
    channels,
    ...rest
})
const open = async (document: unknown, connections = [chat]) => {
    server.connectorKinds = [chatKind, githubKind]
    server.connections = connections
    server.draft = draftAt(1, document)
    await render('/projects/web/configure/channels')
}

const main = () => window.document.querySelector('main')?.textContent ?? ''
const rows = () => [...window.document.querySelectorAll('tbody tr')]
const row = (name: string) =>
    rows().find((each) => each.querySelector('th .ledger__free')?.firstChild?.textContent === name)
const cell = (name: string, column: string) =>
    row(name)?.querySelector(`td[data-label="${column}"]`)?.textContent
const hears = (name: string) =>
    [...(row(name)?.querySelectorAll('td[data-label="What sends there"] li') ?? [])].map(
        (each) => each.textContent
    )

afterEach(async () => {
    await chooseLocale('en', false)
})

describe('the channels of a project', () => {
    it('says of each where it posts, through what, and what sends there', async () => {
        await open(
            asPublished({
                ...withChannels([releases, oncall]),
                project: {
                    ...(starter.project as object),
                    defaultChannel: 'releases',
                    timezone: 'Europe/London'
                },
                actions: [
                    {
                        id: 'deploy',
                        label: 'Deploy',
                        availability: { releaseTypes: ['release'], environments: ['production'] },
                        executor: { kind: 'manual.checklist' },
                        notify: [{ events: ['run.started'], channels: ['oncall'] }]
                    }
                ],
                routing: [
                    {
                        id: 'failures',
                        name: 'Failures',
                        when: 'event.status == "failed"',
                        channels: ['oncall']
                    }
                ],
                cards: [{ event: 'release.ready', channel: 'releases', blocks: [] }]
            })
        )

        expect(row('Releases')?.querySelector('th')?.textContent).toBe(
            'ReleasesGoogle ChatCards in English, times in Europe/London'
        )
        expect(cell('Releases', 'Where it posts')).toBe('Space spaces/AAAA')
        expect(cell('Releases', 'Connection')).toBe('Acme Chat')
        expect(hears('Releases')).toEqual(['Default: what no route takes', 'Has 1 card template of its own'])
        expect(row('On call')?.querySelector('th')?.textContent).toContain(
            'Cards in Thai, times in Asia/Bangkok'
        )
        expect(cell('On call', 'Where it posts')).toBe(
            'The webhook URL in the secret ONCALL_HOOKA webhook takes no presses: its cards have no buttons that act'
        )
        expect(hears('On call')).toEqual(['Route Failures', 'The action Deploy'])
    })

    it('says where nothing sends to one, also where only a card template names it', async () => {
        await open(
            withChannels([releases], { cards: [{ event: 'release.ready', channel: 'releases', blocks: [] }] })
        )

        expect(hears('Releases')).toEqual(['Nothing sends here', 'Has 1 card template of its own'])
    })

    it('says why nothing reaches a channel, as the card job would give up', async () => {
        const slack = { id: 's', name: 'Slack one', kind: 'slack', connection: chatId, target: 'C0123' }
        const channels = [
            { ...releases, id: 'none', name: 'No link', connection: undefined },
            { ...releases, id: 'gone', name: 'Gone', connection: '33333333-3333-4333-8333-333333333333' },
            { ...releases, id: 'off', name: 'Off', connection: otherId },
            slack
        ]
        await open(withChannels(channels), [
            chat,
            connectionAt({ id: otherId, kind: 'google_chat', name: 'Old Chat', status: 'disabled' })
        ])

        expect(cell('No link', 'Connection')).toBe('No connectionWithout a connection nothing reaches it.')
        expect(cell('Gone', 'Connection')).toBe(
            'A connection that is not thereNothing reaches it until it has a connection that is there.'
        )
        expect(cell('Off', 'Connection')).toBe('Old ChatThe connection is turned off, so nothing reaches it.')
        expect(cell('Slack one', 'Connection')).toBe(
            'Acme ChatGrant cannot post to Slack yet, so nothing reaches this channel.'
        )
    })

    it.each([
        [
            'another kind',
            { kind: 'github' },
            'The connection is not a Google Chat one, so nothing reaches it.'
        ],
        ['failing', { status: 'error' as const }, 'The last check of the connection found a problem.'],
        ['degraded', { status: 'degraded' as const }, 'The last check of the connection found a problem.'],
        ['not checked', { status: 'pending' as const }, 'The connection has not been checked yet.']
    ])('says of a connection that is %s', async (_, change, words) => {
        await open(withChannels([releases]), [{ ...chat, ...change }])

        expect(cell('Releases', 'Connection')).toBe(`Acme Chat${words}`)
    })

    const notAllowed =
        'This project may not use the connection, so nothing reaches it. Choose another, or ask an owner or admin of the organization to allow the project.'

    it('asks for the connections as this project may use them, and says of one it may not', async () => {
        await open(withChannels([releases]), [{ ...chat, projectMayUse: false }])

        expect(cell('Releases', 'Connection')).toBe(`Acme Chat${notAllowed}`)
        expect(sent('GET', '/api/v1/connections?project=web')).not.toEqual([])
        expect(sent('GET', '/api/v1/connections')).toEqual([])
    })

    it('says first that a connection is off, as the card job asks that first', async () => {
        await open(withChannels([releases]), [{ ...chat, status: 'disabled', projectMayUse: false }])

        expect(cell('Releases', 'Connection')).toBe(
            'Acme ChatThe connection is turned off, so nothing reaches it.'
        )
    })

    it('finds a connection by its id written in capitals', async () => {
        const id = 'ABCDEF12-1111-4111-8111-111111111111'
        await open(withChannels([{ ...releases, connection: id }]), [{ ...chat, id: id.toLowerCase() }])

        expect(cell('Releases', 'Connection')).toBe('Acme Chat')
    })

    const replace =
        ' If it was part of a webhook URL and has been saved or shared, replace that webhook in the chat.'
    const toSpace =
        'A URLThis is a URL, which may hold a key. Write the space’s name here, such as spaces/AAAA.'
    const toName =
        'A URLThis is a URL, and a webhook’s URL holds its own key. Write a name here, such as RELEASE_HOOK_URL, and keep the URL under it: on the Secrets page, or in the connection’s secrets.'

    it('does not show a URL that is written as a target, of any kind or way', async () => {
        const url = 'https://hooks.example.test/services/T0/SECRETKEY'
        await open(
            withChannels([
                { id: 'a', name: 'App', kind: 'google_chat', connection: chatId, target: url },
                { id: 'h', name: 'Hook', kind: 'webhook', target: url },
                { id: 'e', name: 'Encoded', kind: 'slack', target: encodeURIComponent(url) }
            ])
        )

        // Only a channel of Google Chat is told of a space.
        const toOther =
            'A URLThis holds a URL or a part of one, such as ?, & or =, which may carry a key. Write where the channel posts without it.'
        expect(cell('App', 'Where it posts')).toBe(toSpace + replace)
        expect(cell('Hook', 'Where it posts')).toBe(toName + replace)
        expect(cell('Encoded', 'Where it posts')).toBe(toOther + replace)
        expect(window.document.body.innerHTML).not.toContain('SECRETKEY')
    })

    it.each([
        [
            'a token alone for a webhook',
            { mode: 'webhook', target: 'AbC-SECRETKEY' },
            'What is written is not a secret’s name, so no card is sent. Write a name here, such as RELEASE_HOOK_URL, and keep the webhook URL under it.'
        ],
        [
            'a token alone for the app',
            { target: 'AbC-SECRETKEY' },
            'What is written is not a space’s name, so no card is sent. Write one such as spaces/AAAA.'
        ],
        [
            'what is not text',
            { target: { url: 'SECRETKEY' } },
            'What is written is not text, so no card is sent. Write where the channel posts, as text.'
        ]
    ])('does not show %s, and says what to write', async (_, more, says) => {
        await open(withChannels([{ ...releases, ...more }]))

        expect(cell('Releases', 'Where it posts')).toBe(`Not shown${says}${replace}`)
        expect(window.document.body.innerHTML).not.toContain('SECRETKEY')
    })

    it('says in Thai that a token is not shown, and to replace the webhook', async () => {
        await chooseLocale('th')
        await open(withChannels([{ ...releases, mode: 'webhook', target: 'AbC-SECRETKEY' }]))

        expect(main()).toContain('ไม่แสดง')
        expect(main()).toContain('ให้เปลี่ยน webhook นั้นในแชตด้วย')
        expect(window.document.body.innerHTML).not.toContain('SECRETKEY')
    })

    it.each(['slack', 'teams', 'discord', 'email'])(
        'tells a %s channel of no space, whatever is wrong with its target',
        async (kind) => {
            await open(
                withChannels([
                    { id: 'a', name: 'Text', kind, target: { url: 'x' } },
                    { id: 'b', name: 'Url', kind, target: 'a?b=c@acme.test' }
                ])
            )

            expect(main()).toContain('Write where the channel posts, as text.')
            expect(main()).toContain('Write where the channel posts without it.')
            expect(main()).not.toContain('spaces/')
        }
    )

    it('reads a target of null as none yet', async () => {
        await open(withChannels([{ ...releases, target: null }]))

        expect(cell('Releases', 'Where it posts')).toBe('Nowhere yet')
    })

    it('says there is none', async () => {
        await open(asPublished(starter))

        expect(main()).toContain('No channel yet')
        expect(window.document.querySelector('table')).toBeNull()
    })

    it('says so where the channels are not a list', async () => {
        await open(withChannels('everyone'))

        expect(main()).toContain('written as something other than a list of channels')
        expect(main()).not.toContain('No channel yet')
    })

    it('shows what is written where it is not what the page knows', async () => {
        const odd = { toString: 1 }
        await open({
            ...withChannels([{ id: odd, name: odd, kind: odd, connection: odd, target: odd, locale: odd }]),
            routing: 'none',
            actions: [{ notify: odd }, { notify: [null, { channels: odd }] }],
            cards: odd
        })

        expect(row('Without a name')?.textContent).toContain('{"toString":1}')
        expect(row('Without a name')?.textContent).toContain('Cards in {"toString":1}, times in UTC')
        // A target that is no text may hold anything, so it alone is not shown.
        expect(cell('Without a name', 'Where it posts')).toContain('Not shown')
        expect(hears('Without a name')).toEqual(['Nothing sends here'])
    })

    it('shows what the draft check says of a channel in its row', async () => {
        await open(withChannels([{ ...releases, target: '' }]))

        expect(row('Releases')?.querySelector('th .fault')?.textContent).toContain('Cannot be empty')
    })

    it('says above the list what is wrong with the default', async () => {
        await open({
            ...withChannels([releases]),
            project: { ...(starter.project as object), defaultChannel: 'nowhere' }
        })

        expect(main()).toContain('nowhere')
    })

    it('lists them still where the connections cannot be read, and asks again', async () => {
        server.connectionsDown = true
        await open(withChannels([releases]))

        expect(cell('Releases', 'Connection')).toBe('Not looked at')
        expect(main()).toContain('The connections could not be read.')
        server.connectionsDown = false
        await act(async () =>
            [...window.document.querySelectorAll('button')]
                .find((each) => each.textContent === 'Try again')
                ?.click()
        )
        await settle()
        expect(cell('Releases', 'Connection')).toBe('Acme Chat')
    })

    it('says the default where a phone shows nothing to choose it with', async () => {
        await open(
            withChannels([releases], {
                project: { ...(starter.project as object), defaultChannel: releases.id }
            })
        )
        const phone = () =>
            [...window.document.querySelectorAll('main .phone-only')].map((each) => each.textContent)

        expect(phone()).toEqual([
            'To change the channels and routes, open this on a computer or in a wider window.',
            `Anything else goes to: ${releases.name}`
        ])
        // The box is among what a phone does not show.
        expect(window.document.querySelector('main select')?.closest('.edits')).not.toBeNull()
    })

    it('is in Thai', async () => {
        await chooseLocale('th', false)
        await open(withChannels([releases]))

        expect(main()).toContain('โพสต์ที่')
        expect(main()).toContain('ไม่มีอะไรส่งมาที่นี่')
    })
})
