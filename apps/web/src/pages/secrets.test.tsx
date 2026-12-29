// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The secrets a project names (04 §14.2): what reads each and whether its connection keeps one.

import { parseConfig } from '@grantgate/config-model'
import { checkConfig } from '@grantgate/core'
import { act } from 'react'
import { describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { keyed } from '../draft-document.ts'
import { chooseLocale } from '../i18n.ts'
import { secretUses } from '../secret-facts.ts'
import { connectionAt, draftAt, render, scriptedPages, server, settle } from './project-pages.fixtures.tsx'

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
        expect(row('TEAM_HOOK')).toContain(
            'Channel team: its webhook addressChat keeps no secret of this name'
        )
        expect(
            window.document.querySelector(`[data-secret="DEPLOY_KEY"] a[href="/connections/${HTTP}"]`)
        ).not.toBeNull()
        expect(main()).toContain('The project keeps no value of a secret.')
        // Nothing is set here.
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
        expect(row('TEAM_HOOK')).toContain('Channel team: its webhook address')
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
