// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The secrets a project names (04 §14.2): what reads each and whether its connection keeps one.

import { parseConfig } from '@grantgate/config-model'
import { checkConfig } from '@grantgate/core'
import { act } from 'react'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { ProjectSecretConnection, ProjectSecretsView } from '../api.ts'
import { starterDocument } from '../draft-data.ts'
import { keyed } from '../draft-document.ts'
import { chooseLocale } from '../i18n.ts'
import { secretUses } from '../secret-facts.ts'
import {
    connectionAt,
    draftAt,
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

const HTTP = '11111111-1111-4111-8111-111111111111'
const CHAT = '33333333-3333-4333-8333-333333333333'
const starter = starterDocument(1, { slug: 'web', name: 'Web' })
// Only names are ever written here, and only names come back from the server.
const kept = (...names: string[]) =>
    names.map((name) => ({
        name,
        version: 1,
        fingerprint: 'a1b2c3d4',
        updatedAt: '2026-12-11T09:00:00.000Z'
    }))

const action = (config: Record<string, unknown>, executor: Record<string, unknown> = {}) => ({
    id: 'deploy',
    label: 'Deploy',
    availability: { releaseTypes: ['release'], environments: ['production'] },
    executor: { kind: 'http.request', connection: HTTP, config: { path: '/run', ...config }, ...executor }
})
const headers = { headers: { 'X-Key': '{{ secrets.DEPLOY_KEY }}' } }
const hook = { id: 'team', kind: 'google_chat', mode: 'webhook', connection: CHAT, target: 'TEAM_HOOK' }
const document_ = {
    ...starter,
    actions: [action(headers)],
    channels: [hook],
    secrets: [{ name: 'DEPLOY_KEY', description: 'Lets Grant start a deploy.' }, { name: 'OLD_KEY' }]
}

const open = async (document: unknown = document_) => {
    server.draft = draftAt(1, document)
    await render('/projects/web/configure/variables')
}
const main = () => window.document.querySelector('main')?.textContent ?? ''
const rows = () => [...window.document.querySelectorAll('[data-secret]')]
const row = (name: string) => window.document.querySelector(`[data-secret="${name}"]`)?.textContent ?? ''
/** The paragraph that says this. */
const line = (said: string) =>
    [...window.document.querySelectorAll('[data-secret] p')].find((each) => each.textContent?.includes(said))
const connected = () => {
    server.connections = [
        connectionAt({ id: HTTP, kind: 'http', name: 'Deploy API', secrets: kept('DEPLOY_KEY') }),
        connectionAt({ id: CHAT, kind: 'google_chat', name: 'Chat', secrets: kept() })
    ]
}

describe('the secrets a project names', () => {
    it('lists each with what reads it and whether that connection keeps one', async () => {
        connected()
        await open()

        expect(rows().map((each) => each.querySelector('h3')?.textContent)).toEqual([
            'DEPLOY_KEY',
            'OLD_KEY',
            'TEAM_HOOK'
        ])
        expect(row('DEPLOY_KEY')).toContain('Lets Grant start a deploy.')
        expect(row('DEPLOY_KEY')).toContain('so an export names it')
        expect(row('DEPLOY_KEY')).toContain('Action Deploy: the settings of where it runsKept on Deploy API.')
        expect(row('OLD_KEY')).toContain('Nothing reads it.')
        expect(row('TEAM_HOOK')).toContain('an export does not name it')
        expect(row('TEAM_HOOK')).toContain('Channel team: its webhook URLChat keeps no secret of this name')
        expect(
            window.document.querySelector(`[data-secret="DEPLOY_KEY"] a[href="/connections/${HTTP}"]`)
        ).not.toBeNull()
        // Who is refused the list of values is shown no fault, and nothing to set.
        expect(window.document.querySelectorAll('[role="alert"]')).toHaveLength(0)
        expect(window.document.querySelectorAll('[data-secret] input, [data-secret] button')).toHaveLength(0)
    })

    it.each([
        ['no connection is chosen', { connection: undefined }, 'No connection is chosen'],
        [
            'its connection is not there',
            { connection: CHAT.replace('3', '4') },
            'not one of the organization’s'
        ]
    ])('says where %s', async (_, executor, said) => {
        connected()
        await open({ ...starter, actions: [action(headers, executor)] })

        expect(row('DEPLOY_KEY').replace("'", '’')).toContain(said)
    })

    it('does not guess while the connections cannot be read, and asks again', async () => {
        connected()
        server.connectionsDown = true
        await open()

        expect(row('DEPLOY_KEY')).toContain('Not known yet')
        server.connectionsDown = false
        const again = [...window.document.querySelectorAll('button')].find(
            (each) => each.textContent === 'Try again'
        )
        await act(async () => again?.click())
        await settle()

        expect(row('DEPLOY_KEY')).toContain('Kept on Deploy API.')
    })

    it('does not say none, or that nothing reads one, while a setting cannot be read', async () => {
        const broken = action({ headers: { 'X-Key': '{{ secrets.DEPLOY_KEY' } })
        await open({ ...starter, actions: [broken] })

        expect(main()).toContain('Some parts cannot be read, so they may use a secret')
        expect(main()).toContain('No secret is seen to be named.')
        expect(main()).not.toContain('No secret is named.')
    })

    it('says the same of a listed one that only such a setting may read', async () => {
        const broken = action({ headers: { 'X-Key': '{{ secrets.DEPLOY_KEY' } })
        await open({ ...starter, actions: [broken], secrets: [{ name: 'DEPLOY_KEY' }] })

        expect(row('DEPLOY_KEY')).toContain('Nothing is seen to read it.')
    })

    it.each([
        ['the actions', { actions: [action(headers), null] }, 'The actions'],
        ['the listed secrets', { secrets: [...document_.secrets, null] }, 'The list of secrets'],
        ['a listed secret', { secrets: [...document_.secrets, { name: 7 }] }, 'The list of secrets'],
        ['the channels', { channels: [hook, null] }, 'The channels'],
        ['a channel', { channels: [hook, { ...hook, id: 'odd', target: 7 }] }, 'Channel odd: its webhook'],
        [
            'where an action runs',
            { actions: [action(headers), { ...action({ headers: 'x' }), id: 'odd', label: 'Odd' }] },
            'Action Odd: the settings of where it runs'
        ]
    ])('keeps what it can read beside an odd item among %s, and says so', async (_, over, said) => {
        connected()
        await open({ ...document_, ...over })

        expect(rows().map((each) => each.querySelector('h3')?.textContent)).toEqual([
            'DEPLOY_KEY',
            'OLD_KEY',
            'TEAM_HOOK'
        ])
        expect(row('DEPLOY_KEY')).toContain('Action Deploy: the settings of where it runs')
        expect(row('TEAM_HOOK')).toContain('Channel team: its webhook URL')
        expect(main()).toContain('Some parts cannot be read, so they may use a secret')
        expect(main()).toContain(said)
        expect(row('OLD_KEY')).toContain('Nothing is seen to read it.')
    })

    it('asks for the name a webhook target has once publishing has trimmed it', async () => {
        server.connections = [
            connectionAt({ id: CHAT, kind: 'google_chat', name: 'Chat', secrets: kept('TEAM_HOOK') })
        ]
        const spaced = { ...starter, channels: [{ ...hook, target: ' TEAM_HOOK ' }] }
        expect(parseConfig(spaced).config?.channels[0]?.target).toBe('TEAM_HOOK')

        await open(spaced)

        expect(row('TEAM_HOOK')).toContain('Kept on Chat.')
    })

    it('is said in Thai', async () => {
        connected()
        await chooseLocale('th')
        await open()

        expect(main()).toContain('Variable และ Secret')
        expect(row('DEPLOY_KEY')).toContain('เก็บอยู่ที่ Deploy API')
        await chooseLocale('en', false)
    })

    it.each([
        ['a header', headers],
        ['the secret of its sign-in', { auth: { type: 'bearer', secret: '{{ secrets.DEPLOY_KEY }}' } }],
        [
            'the username of its sign-in',
            {
                auth: {
                    type: 'basic',
                    username: '{{ secrets.DEPLOY_KEY }}',
                    secret: '{{ secrets.DEPLOY_KEY }}'
                }
            }
        ],
        ['its path', { path: '/run/{{ secrets.DEPLOY_KEY }}' }],
        ['its query', { query: { key: '{{ secrets.DEPLOY_KEY }}' } }],
        ['its body', { body: { key: '{{ secrets.DEPLOY_KEY }}' } }]
    ])('takes %s to read one only where publishing lets it', (_, config) => {
        const document = { ...starter, actions: [action(config)] }
        let made = 0
        const next = () => {
            made += 1
            return `k${made}`
        }
        const read = secretUses(keyed(document, next)).secrets.length > 0
        const { errors } = checkConfig(document, {
            connections: new Map([
                [HTTP, { kind: 'http', capabilities: ['executor'], executorKinds: ['http.request'] }]
            ]),
            guardrails: {},
            requireBound: true
        })

        expect(read).toBe(!errors.some((issue) => issue.code === 'TPL-120'))
    })

    it.each([null, 'x', { secrets: 'x', channels: {}, actions: [null] }, { secrets: [null, { name: 7 }] }])(
        'takes a document of any shape: %j',
        (document) => {
            expect(secretUses(document).secrets).toEqual([])
        }
    )
})

const API = {
    id: HTTP,
    name: 'Deploy API',
    keeps: 'value' as const,
    address: 'https://deploy.example.com',
    rowVersion: 3,
    secrets: ['DEPLOY_KEY'],
    allowed: true
}
const VALUE = {
    id: 'v-1',
    connectionId: HTTP,
    name: 'DEPLOY_KEY',
    version: 2,
    fingerprint: 'beefbeef',
    updatedAt: '2026-12-11T09:00:00.000Z',
    updatedBy: 'u-2',
    updatedByName: 'Kim',
    updatedByEmail: null
}
const at = (change: 'allowed' | 'step_up' | 'protected') => [
    { connectionId: HTTP, name: 'DEPLOY_KEY', change }
]
const listed = (over: Partial<ProjectSecretsView> = {}) => {
    server.projectSecrets = { items: [], connections: [API], places: at('allowed'), ...over }
}
const TYPED = 'sk-typed-7f3a9c'
const PUT = `/secrets/${HTTP}/DEPLOY_KEY`
const SET = 'Set a value of DEPLOY_KEY for Deploy API'
const DELETE = 'Delete the value of DEPLOY_KEY for Deploy API'
const labelled = (label: string) => window.document.querySelector<HTMLElement>(`[aria-label="${label}"]`)
const dialog = () => window.document.querySelector('dialog')
const field = () => window.document.querySelector('dialog input') as HTMLInputElement
const click = async (element: Element | null | undefined) => {
    expect(element).toBeTruthy()
    await act(async () => (element as HTMLElement).click())
    await settle()
}
const inDialog = (label: string) =>
    [...(dialog()?.querySelectorAll('button') ?? [])].find((each) => each.textContent === label)
/** Everywhere a typed value could be left, once its dialog is closed. */
const held = () =>
    [
        window.document.documentElement.outerHTML,
        window.location.href,
        JSON.stringify({ ...window.localStorage }),
        JSON.stringify({ ...window.sessionStorage }),
        JSON.stringify(
            queries
                .getQueryCache()
                .getAll()
                .map((query) => [query.queryKey, query.state])
        ),
        JSON.stringify(
            queries
                .getMutationCache()
                .getAll()
                .map((mutation) => mutation.state)
        )
    ].join('\n')

describe('the values a project keeps of its secrets', () => {
    it.each([
        ['Kim', 'kim@acme.test', 'set on ', ' by kim@acme.test, which calls itself “Kim”.'],
        [null, 'kim@acme.test', 'set by kim@acme.test on ', '.'],
        [null, null, 'Version 2, fingerprint beefbeef, set on ', '.']
    ])('say who set one by the name %s and the address %s', async (name, email, ...said) => {
        connected()
        listed({ items: [{ ...VALUE, updatedByName: name, updatedByEmail: email }] })
        await open()

        for (const words of said) expect(row('DEPLOY_KEY')).toContain(words)
    })

    it('show where each goes, and which value a run would use', async () => {
        connected()
        listed({ items: [VALUE] })
        await open()

        for (const said of [
            'Through Deploy API',
            'Sent to https://deploy.example.com',
            'Version 2, fingerprint beefbeef, set on ',
            ' by an account that calls itself “Kim”.',
            'A run uses this project’s value.',
            'This project keeps it for Deploy API.'
        ]) {
            expect(row('DEPLOY_KEY')).toContain(said)
        }
        // The server offers no connection to keep its webhook URL for.
        expect(row('TEAM_HOOK')).not.toContain('Through')
    })

    it.each([
        ['the connection’s own', ['DEPLOY_KEY'], 'A run uses the connection’s own secret.'],
        ['nothing', [], 'A run has nothing to use, so it would fail.']
    ])('say that a run uses %s where the project keeps none', async (_, secrets, said) => {
        server.connections = [
            connectionAt({ id: HTTP, kind: 'http', name: 'Deploy API', secrets: kept(...secrets) })
        ]
        listed({ connections: [{ ...API, secrets }] })
        await open()

        expect(row('DEPLOY_KEY')).toContain('This project keeps no value of its own here.')
        expect(row('DEPLOY_KEY')).toContain(said)
        expect(labelled(DELETE)).toBeNull()
    })

    it.each([
        ['the project keeps one', [VALUE], []],
        ['the connection keeps one', [], ['DEPLOY_KEY']],
        ['none is kept', [], []]
    ])('say that no run goes through a connection turned off where %s', async (_, items, secrets) => {
        server.connections = [
            connectionAt({
                id: HTTP,
                kind: 'http',
                name: 'Deploy API',
                status: 'disabled',
                secrets: kept(...secrets)
            })
        ]
        listed({ items, connections: [{ ...API, secrets }] })
        await open()

        expect(line('Deploy API is turned off, so no run is sent through it.')?.className).toContain('fault')
        expect(row('DEPLOY_KEY')).not.toContain('A run uses')
        expect(row('DEPLOY_KEY')).not.toContain('A run has nothing')
        // It can still be set, for when the connection is turned on again.
        expect(row('DEPLOY_KEY')).toContain(items.length ? 'Replace the value' : 'Set')
    })

    it('are only deleted for a connection the project may no longer use, and said to go nowhere', async () => {
        connected()
        listed({ items: [VALUE], connections: [{ ...API, allowed: false }] })
        await open()

        expect(row('DEPLOY_KEY')).toContain(
            'This project may no longer use this connection, so no run sends this value. Delete it, or ask an owner or admin of the organization to allow the project.'
        )
        expect(row('DEPLOY_KEY')).not.toContain('A run uses')
        expect(labelled(SET)).toBeNull()
        expect(labelled('Replace the value of DEPLOY_KEY for Deploy API')).toBeNull()
        expect(labelled(DELETE)).not.toBeNull()
    })

    it('are set and replaced, and what was typed is left nowhere', async () => {
        connected()
        listed()
        await open()
        await click(labelled(SET))

        expect(dialog()?.textContent).toContain('It is sent only to https://deploy.example.com')
        expect(field().type).toBe('password')
        expect(inDialog('Save')?.disabled).toBe(true)
        await type(field(), TYPED)
        await press('Save')

        expect(sent('PUT', PUT).map((request) => request.body)).toEqual([
            { value: TYPED, connectionRowVersion: 3, replaces: null }
        ])
        expect(dialog()).toBeNull()
        expect(row('DEPLOY_KEY')).toContain('Version 1, fingerprint 0a1b2c3d')
        expect(held()).not.toContain(TYPED)

        await click(labelled('Replace the value of DEPLOY_KEY for Deploy API'))
        expect(field().value).toBe('')
        await type(field(), `${TYPED}-2`)
        await press('Save')

        expect(sent('PUT', PUT).at(-1)?.body).toEqual({
            value: `${TYPED}-2`,
            connectionRowVersion: 3,
            replaces: { id: 'v-1', version: 1, fingerprint: '0a1b2c3d' }
        })
        expect(held()).not.toContain(TYPED)
    })

    it('are deleted as they were seen, after asking', async () => {
        connected()
        listed({ items: [VALUE] })
        await open()
        await click(labelled(DELETE))

        expect(dialog()?.textContent).toContain('Runs will then use the secret that Deploy API keeps itself.')
        // A value is not a webhook URL: nothing of it is said to stay in a chat.
        expect(dialog()?.textContent).not.toContain('revoke')
        await click(inDialog('Delete the value'))

        expect(sent('DELETE', `${PUT}?id=v-1&version=2&fingerprint=beefbeef`)).toHaveLength(1)
        expect(dialog()).toBeNull()
        expect(row('DEPLOY_KEY')).toContain('This project keeps no value of its own here.')
        // The button that opened it is gone: the keyboard is on the one beside it.
        expect(window.document.activeElement).toBe(labelled(SET))
    })

    it('show a change that was saved although the list cannot be read after it', async () => {
        connected()
        listed()
        await open()
        await click(labelled(SET))
        await type(field(), TYPED)
        server.projectSecretsDown = true
        await press('Save')

        expect(dialog()).toBeNull()
        expect(row('DEPLOY_KEY')).toContain('Version 1, fingerprint 0a1b2c3d')

        await click(labelled(DELETE))
        await click(inDialog('Delete the value'))

        expect(dialog()).toBeNull()
        expect(row('DEPLOY_KEY')).toContain('This project keeps no value of its own here.')
    })

    it('are not offered under a name the server refuses, and it says why', async () => {
        connected()
        listed()
        await open({ ...starter, actions: [action({ headers: { 'X-Key': '{{ secrets.deploy_key }}' } })] })

        expect(row('deploy_key')).toContain('No value can be kept under this name.')
        expect(window.document.querySelectorAll('[data-secret] button')).toHaveLength(0)
    })

    it('name no address where the connection has none', async () => {
        connected()
        listed({ connections: [{ ...API, address: null }] })
        await open()
        expect(row('DEPLOY_KEY')).not.toContain('Sent to')
        await click(labelled(SET))

        expect(dialog()?.textContent).toContain('It is sent only to the address of Deploy API.')
        expect(dialog()?.textContent).not.toContain('null')
    })

    it('are listed for a name the draft no longer names, and can be deleted there', async () => {
        connected()
        listed({ items: [{ ...VALUE, name: 'RETIRED' }], places: [] })
        await open()

        expect(row('RETIRED')).toContain('Version 2')
        await click(labelled('Delete the value of RETIRED for Deploy API'))
        await click(inDialog('Delete the value'))

        expect(row('RETIRED')).toBe('')
        expect(window.document.activeElement?.id).toBe('project-secrets')
    })

    it('are shown the connection as it is now where it changed, and sent again only when asked', async () => {
        connected()
        listed()
        await open()
        await click(labelled(SET))
        await type(field(), TYPED)
        listed({ connections: [{ ...API, rowVersion: 4, address: 'https://moved.example.com' }] })
        server.projectSecretProblem = {
            status: 409,
            body: { code: 'connection.changed', detail: 'The connection changed.' }
        }
        await press('Save')

        expect(sent('PUT', PUT)).toHaveLength(1)
        expect(dialog()?.textContent).toContain('https://moved.example.com')
        expect(dialog()?.textContent).toContain('The connection changed.')
        expect(field().value).toBe(TYPED)
        await press('Save')

        expect(sent('PUT', PUT).at(-1)?.body).toMatchObject({ connectionRowVersion: 4 })
        expect(dialog()).toBeNull()
    })

    it('are sent again after a passkey confirmation where the server asks for one', async () => {
        server.passkey = true
        connected()
        listed({ places: at('step_up') })
        await open()
        expect(row('DEPLOY_KEY')).toContain('Changing it asks for your passkey.')

        await click(labelled(SET))
        await type(field(), TYPED)
        server.projectSecretProblem = {
            status: 403,
            body: { code: 'auth.step_up_required', detail: 'Confirm with your passkey.' }
        }
        await press('Save')

        expect(field().value).toBe(TYPED)
        await press('Confirm with your passkey')

        expect(passkey.signIn).toHaveBeenCalled()
        const bodies = sent('PUT', PUT).map((request) => request.body)
        expect(bodies).toHaveLength(2)
        expect(bodies[1]).toEqual(bodies[0])
        expect(dialog()).toBeNull()
        expect(held()).not.toContain(TYPED)
    })

    it('cannot be changed where the server says the person may not', async () => {
        connected()
        listed({ items: [VALUE], places: at('protected') })
        await open()

        expect(row('DEPLOY_KEY')).toContain('only a project admin can change it')
        expect(labelled(DELETE)).toBeNull()
        expect(window.document.querySelectorAll('[data-secret] button')).toHaveLength(0)
    })

    it('cannot be changed in an archived project', async () => {
        server.projects = [{ id: 'p-1', slug: 'web', name: 'Web', archived: true }]
        connected()
        listed({ items: [VALUE] })
        await open()

        expect(main()).toContain('This project is archived, so its secrets cannot be changed.')
        expect(window.document.querySelectorAll('[data-secret] button')).toHaveLength(0)
    })

    it('are said in Thai', async () => {
        connected()
        listed({ items: [VALUE] })
        await chooseLocale('th')
        await open()

        expect(row('DEPLOY_KEY')).toContain('ส่งไปที่ https://deploy.example.com')
        expect(row('DEPLOY_KEY')).toContain('Run จะใช้ค่าของโปรเจกต์นี้')
        await chooseLocale('en', false)
    })
})

const ROOM = {
    id: CHAT,
    name: 'Chat',
    keeps: 'address' as const,
    address: null,
    rowVersion: 1,
    secrets: [] as string[],
    allowed: true,
    change: 'allowed' as const
}

describe('the webhook URL a project keeps for its channels', () => {
    const URL_TYPED = 'https://chat.googleapis.com/v1/spaces/AAAA/messages?key=k&token=typed-7f3a9c'
    const VALUE_AT = { ...VALUE, id: 'v-9', connectionId: CHAT, name: 'TEAM_HOOK' }
    const PUT_HOOK = `/secrets/${CHAT}/TEAM_HOOK`
    const SET_HOOK = 'Set the webhook URL TEAM_HOOK for Chat'
    const DELETE_HOOK = 'Delete the webhook URL TEAM_HOOK for Chat'
    const team = { ...hook, name: 'Team room' }
    const posting = { ...starter, channels: [team] }
    const offered = (over: Partial<ProjectSecretsView> = {}, change: 'allowed' | 'protected' = 'allowed') => {
        server.projectSecrets = {
            items: [],
            connections: [ROOM],
            places: [{ connectionId: CHAT, name: 'TEAM_HOOK', change }],
            ...over
        }
    }

    it('is asked for by the channel that posts to it, and sent as typed', async () => {
        connected()
        offered()
        await open(posting)

        for (const said of [
            'Through Chat',
            'The webhook URL that Team room posts to.',
            'This project keeps no webhook URL of its own here.',
            'There is no URL to post to, so no card can be sent.',
            'Neither this project nor Chat keeps a URL under this name, so no card can be sent.'
        ]) {
            expect(row('TEAM_HOOK')).toContain(said)
        }
        expect(row('TEAM_HOOK')).not.toContain('Sent to')
        expect(line('There is no URL to post to')?.className).toContain('fault')

        await click(labelled(SET_HOOK))

        expect(dialog()?.textContent).toContain('The webhook URL that Team room posts to.')
        expect(dialog()?.textContent).toContain('Whoever has the URL can post to the space.')
        expect(dialog()?.textContent).not.toContain('address')
        expect(dialog()?.querySelector('label')?.textContent).toBe('Webhook URL')
        expect(field().type).toBe('password')
        await type(field(), URL_TYPED)
        await press('Save')

        expect(sent('PUT', PUT_HOOK).map((request) => request.body)).toEqual([
            { value: URL_TYPED, connectionRowVersion: 1, replaces: null }
        ])
        expect(row('TEAM_HOOK')).toContain('Cards go to the URL this project keeps.')
        expect(row('TEAM_HOOK')).toContain('This project keeps it for Chat.')
        expect(held()).not.toContain('typed-7f3a9c')
    })

    it('shows the connector’s sentence where the server refuses what was typed', async () => {
        connected()
        offered()
        await open(posting)
        await click(labelled(SET_HOOK))
        await type(field(), 'https://example.com/nothing')
        server.projectSecretProblem = {
            status: 422,
            body: {
                code: 'secret.invalid_address',
                detail: 'This is not a webhook URL the channel can post to, so nothing was saved.',
                hint: 'Copy the webhook URL from the space.'
            }
        }
        await press('Save')

        expect(dialog()?.textContent).toContain('This is not a webhook URL the channel can post to')
        expect(dialog()?.textContent).toContain('Copy the webhook URL from the space.')
        expect(field().value).toBe('https://example.com/nothing')
    })

    it('tells who may set it, where the person may not', async () => {
        connected()
        offered({ items: [VALUE_AT] }, 'protected')
        await open(posting)

        expect(row('TEAM_HOOK')).toContain(
            'Only a project admin, or an owner or admin of the organization, can set or delete it.'
        )
        expect(row('TEAM_HOOK')).not.toContain('protected environment')
        expect(window.document.querySelectorAll('[data-secret="TEAM_HOOK"] button')).toHaveLength(0)
    })

    it('is said to come from the connection where the project keeps none', async () => {
        server.connections = [
            connectionAt({ id: CHAT, kind: 'google_chat', name: 'Chat', secrets: kept('TEAM_HOOK') })
        ]
        offered({ connections: [{ ...ROOM, secrets: ['TEAM_HOOK'] }] })
        await open(posting)

        expect(row('TEAM_HOOK')).toContain('Cards go to the URL that Chat keeps.')
        expect(row('TEAM_HOOK')).toContain('Kept on Chat.')
    })

    it.each<[string, string[], string]>([
        ['the connection keeps one', ['TEAM_HOOK'], 'Cards will then go to the URL that Chat keeps.'],
        [
            'neither does',
            [],
            'Neither will keep a URL then, so a channel that names it through Chat gets no cards.'
        ]
    ])('is deleted after being told what cards do then: %s', async (_, secrets, said) => {
        connected()
        offered({ items: [VALUE_AT], connections: [{ ...ROOM, secrets }] })
        await open(posting)
        await click(labelled(DELETE_HOOK))

        expect(dialog()?.textContent).toContain(said)
        expect(dialog()?.textContent).toContain('until the webhook is removed in the chat.')
        await click(inDialog('Delete the webhook URL'))

        expect(sent('DELETE', `${PUT_HOOK}?id=v-9&version=2&fingerprint=beefbeef`)).toHaveLength(1)
    })

    it.each<[string, ProjectSecretConnection['change'], boolean, string | undefined]>([
        [
            'a builder',
            'protected',
            false,
            'Only a project admin, or an owner or admin of the organization, can set or delete it.'
        ],
        ['who must confirm first', 'step_up', true, 'Changing it asks for your passkey.'],
        ['who may', 'allowed', true, undefined],
        ['one the server says nothing of', undefined, false, undefined]
    ])(
        'goes by the connection where no place is listed for the name: %s',
        async (_, change, offers, said) => {
            connected()
            const { change: __, ...bare } = ROOM
            offered({ connections: [{ ...bare, ...(change && { change }) }], places: [] })
            await open(posting)

            expect(labelled(SET_HOOK) !== null).toBe(offers)
            if (said) expect(row('TEAM_HOOK')).toContain(said)
            else expect(row('TEAM_HOOK')).not.toMatch(/Only a project admin|passkey/)
        }
    )

    it('is not said to be posted to through a connection that is turned off', async () => {
        server.connections = [
            connectionAt({ id: CHAT, kind: 'google_chat', name: 'Chat', status: 'disabled', secrets: kept() })
        ]
        offered({ items: [VALUE_AT] })
        await open(posting)

        expect(line('Chat is turned off, so no card is sent through it.')?.className).toContain('fault')
        expect(row('TEAM_HOOK')).not.toContain('Cards go to')
        // It can still be changed, for when the connection is turned on again.
        expect(labelled(DELETE_HOOK)).not.toBeNull()
    })

    it('is not said to be deletable through a connection the project may not use where none is kept', async () => {
        connected()
        offered({ connections: [{ ...ROOM, allowed: false }] })
        await open(posting)

        expect(row('TEAM_HOOK')).toContain('so no card is sent through it.')
        expect(row('TEAM_HOOK')).not.toContain('Delete it')
        expect(labelled(SET_HOOK)).toBeNull()
    })

    it('names under each connection the channels that post through it', async () => {
        const other = '44444444-4444-4444-8444-444444444444'
        server.connections = [
            connectionAt({ id: CHAT, kind: 'google_chat', name: 'Chat', secrets: kept() }),
            connectionAt({ id: other, kind: 'google_chat', name: 'Other chat', secrets: kept() })
        ]
        offered({ connections: [ROOM, { ...ROOM, id: other, name: 'Other chat' }], places: [] })
        await open({
            ...starter,
            channels: [team, { ...team, id: 'ops', name: 'Operations', connection: other }]
        })
        const through = (id: string) => window.document.querySelector(`[data-at="${id}"]`)?.textContent

        expect(through(CHAT)).toContain('The webhook URL that Team room posts to.')
        expect(through(other)).toContain('The webhook URL that Operations posts to.')
    })

    it('is not posted to through a connection the project may no longer use', async () => {
        connected()
        offered({ items: [VALUE_AT], connections: [{ ...ROOM, allowed: false }] })
        await open(posting)

        expect(row('TEAM_HOOK')).toContain('so no card is posted to this URL')
        expect(labelled(SET_HOOK)).toBeNull()
        expect(labelled(DELETE_HOOK)).not.toBeNull()
    })

    it('names each channel that posts to it', async () => {
        connected()
        offered()
        await open({ ...starter, channels: [team, { ...team, id: 'ops', name: 'Operations' }] })

        expect(row('TEAM_HOOK')).toContain('The webhook URL that Team room and Operations post to.')
    })

    it('says where a kept one is posted to by no channel of the draft', async () => {
        connected()
        offered({ items: [VALUE_AT] })
        await open(starter)

        expect(row('TEAM_HOOK')).toContain('A webhook URL that no channel of the draft posts to.')
    })

    const arrive = async (query: string) => {
        server.draft = draftAt(1, posting)
        await render(`/projects/web/configure/variables${query}`)
    }
    const focused = () => window.document.activeElement?.textContent

    it('is there for a link that names one no saved channel does yet', async () => {
        connected()
        offered()
        await arrive(`?secret=NEW_HOOK&connection=${CHAT}`)

        expect(row('NEW_HOOK')).toContain('A webhook URL that no channel of the draft posts to.')
        expect(labelled('Set the webhook URL NEW_HOOK for Chat')).not.toBeNull()
        expect(focused()).toBe('NEW_HOOK')
    })

    it('is not offered to a builder who comes by the link', async () => {
        connected()
        offered({ connections: [{ ...ROOM, change: 'protected' }], places: [] })
        await arrive(`?secret=NEW_HOOK&connection=${CHAT}`)

        expect(row('NEW_HOOK')).toContain(
            'Only a project admin, or an owner or admin of the organization, can set or delete it.'
        )
        expect(labelled('Set the webhook URL NEW_HOOK for Chat')).toBeNull()
        expect(focused()).toBe('NEW_HOOK')
    })

    it('is gone to once what is kept is read', async () => {
        connected()
        offered()
        let release = () => {}
        server.holdProjectSecrets = new Promise((resolve) => {
            release = resolve
        })
        onTestFinished(() => release())
        await arrive(`?secret=NEW_HOOK&connection=${CHAT}`)

        expect(focused()).not.toBe('NEW_HOOK')
        await act(async () => release())
        await settle()

        expect(focused()).toBe('NEW_HOOK')
    })

    it('stays, with its button, after what was set from the link is deleted', async () => {
        connected()
        offered()
        await arrive(`?secret=NEW_HOOK&connection=${CHAT}`)
        await click(labelled('Set the webhook URL NEW_HOOK for Chat'))
        await type(field(), URL_TYPED)
        await press('Save')
        await click(labelled('Delete the webhook URL NEW_HOOK for Chat'))
        await click(inDialog('Delete the webhook URL'))

        expect(window.document.activeElement).toBe(labelled('Set the webhook URL NEW_HOOK for Chat'))
    })

    it('offers the connection a link names in capitals too', async () => {
        const id = 'abcdef00-3333-4333-8333-abcdefabcdef'
        server.connections = [connectionAt({ id, kind: 'google_chat', name: 'Chat', secrets: kept() })]
        offered({ connections: [{ ...ROOM, id }], places: [] })
        await arrive(`?secret=NEW_HOOK&connection=${id.toUpperCase()}`)

        expect(labelled('Set the webhook URL NEW_HOOK for Chat')).not.toBeNull()
    })

    it('is gone to by a link where it is listed already', async () => {
        connected()
        offered()
        await arrive(`?secret=TEAM_HOOK&connection=${CHAT}`)

        expect(rows().filter((each) => each.getAttribute('data-secret') === 'TEAM_HOOK')).toHaveLength(1)
        expect(focused()).toBe('TEAM_HOOK')
    })

    it('is not made up from a link that names no such thing', async () => {
        connected()
        offered()
        await arrive('?secret=not%20a%20name&connection=nothing')

        expect(rows().map((each) => each.getAttribute('data-secret'))).toEqual(['TEAM_HOOK'])
        expect(focused()).not.toBe('TEAM_HOOK')
    })

    it('is said in Thai', async () => {
        connected()
        offered({ items: [VALUE_AT] })
        await chooseLocale('th')
        await open(posting)

        expect(row('TEAM_HOOK')).toContain('ที่อยู่ webhook ที่ Team room โพสต์ไป')
        expect(row('TEAM_HOOK')).toContain('การ์ดจะไปตามที่อยู่ webhook ของโปรเจกต์นี้')
        await chooseLocale('en', false)
    })
})
