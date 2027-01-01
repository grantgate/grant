// SPDX-License-Identifier: Apache-2.0
// Settings and secrets checked against what a connector declares (11 D-11.28), for a connector that
// declares little: what it says must still tell the person what to do.

import type { ConnectionManifest } from '@grantgate/connector-sdk'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { checkConfig, checkSecrets, keepsProjectSecrets, projectKeepsAddress } from './connection-form.ts'
import { CONNECTORS } from './connectors.ts'

const bare: ConnectionManifest = { fields: [], secrets: [], setup: { kind: 'form' } }

describe('the connection form check', () => {
    it('says a connector takes no settings or secrets, rather than listing none', () => {
        expect(checkConfig('Foo', bare, { url: 'x' }).issues[0]?.message).toBe(
            'Foo connections take no settings'
        )
        expect(checkSecrets('Foo', bare, ['TOKEN'], new Set(['TOKEN']))[0]?.message).toBe(
            'Foo connections keep no secrets'
        )
    })

    it('says a choice without options cannot be made', () => {
        const manifest: ConnectionManifest = {
            ...bare,
            fields: [{ key: 'mode', label: 'Mode', help: '', type: 'choice' }]
        }

        expect(checkConfig('Foo', manifest, { mode: 'a' }).issues[0]?.message).toBe(
            'Mode: This connector offers no choices for it'
        )
    })
})

describe('what a connector says of its connections', () => {
    it('is named, every sentence of it, so that a page can say it', () => {
        const said = [...CONNECTORS.values()].flatMap(({ connection }) =>
            connection
                ? [
                      ...connection.fields,
                      ...connection.secrets,
                      ...[connection.otherSecrets, connection.endpoint].flatMap((each) => each ?? [])
                  ]
                : []
        )

        expect(said.length).toBeGreaterThan(10)
        for (const { help, helpWords } of said) {
            expect(untold({ message: help, words: helpWords }), help).toEqual([])
        }
    })
})

describe('which names a project keeps its own address under', () => {
    const chat = CONNECTORS.get('google_chat')

    if (!chat?.connection || !chat.notifier) throw new Error('expected the Google Chat connector')

    const { connection, notifier } = chat

    it('takes any name of a channel’s choosing where the connector says its channels read one', () => {
        expect(projectKeepsAddress(chat, 'ROOM_HOOK')).toBe(true)
        expect([...CONNECTORS.values()].filter((each) => projectKeepsAddress(each, 'ROOM_HOOK'))).toEqual([
            chat
        ])
    })

    it('takes no name the connector declares itself, nor a text that is no name', () => {
        for (const name of ['SERVICE_ACCOUNT_KEY', 'spaces/AAAA', 'room_hook', '']) {
            expect(projectKeepsAddress(chat, name)).toBe(false)
        }
    })

    it('takes none where channels read no address, or the connection takes no other name', () => {
        const { webhookSecret: _, ...silent } = notifier
        const { otherSecrets: __, ...declared } = connection

        expect(projectKeepsAddress({ ...chat, notifier: silent }, 'ROOM_HOOK')).toBe(false)
        expect(projectKeepsAddress({ ...chat, connection: declared }, 'ROOM_HOOK')).toBe(false)
    })
})

describe('which connections a project keeps values for', () => {
    it('takes a connector with secrets of any name and a setting every secret is sent to', () => {
        const http = CONNECTORS.get('http')

        if (!http?.connection) throw new Error('expected the HTTP connector')

        const { connection } = http
        const fields = connection.fields.map((field) => ({ ...field, sendsSecrets: [] }))

        expect([...CONNECTORS.values()].filter(keepsProjectSecrets).map(({ id }) => id)).toEqual(['http'])
        expect(keepsProjectSecrets({ ...http, connection: { ...connection, fields } })).toBe(false)
        expect(keepsProjectSecrets({ ...http, executors: [] })).toBe(false)
    })
})
