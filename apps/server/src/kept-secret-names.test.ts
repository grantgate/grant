// SPDX-License-Identifier: Apache-2.0
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { keptSecretNames, ownSecretValues } from './kept-secret-names.ts'

describe('the secret names kept for a project', () => {
    const connection = (id: string, kind: string, ...names: string[]) => ({
        id,
        kind,
        secrets: names.map((name) => ({ name }))
    })
    const connections = [
        connection('api', 'http', 'SHARED'),
        connection('other', 'http'),
        connection('code', 'github', 'PRIVATE_KEY'),
        connection('gone', 'removed', 'KEY')
    ]
    const own = [
        { connectionId: 'api', name: 'MINE' },
        { connectionId: 'code', name: 'NOT_TAKEN' }
    ]

    it('are each connection’s own and the project’s for it, where the connector takes any name', async () => {
        const asked: unknown[] = []
        const kept = await keptSecretNames({
            listConnections: async () => connections as never,
            listProjectSecrets: async (scope, projectId) => {
                asked.push([scope, projectId])
                return own as never
            }
        })('org', 'project')

        expect([...kept].map(([id, names]) => [id, [...names]])).toEqual([
            ['api', ['SHARED', 'MINE']],
            ['other', []]
        ])
        expect(asked).toEqual([[{ orgId: 'org' }, 'project']])
    })
})

describe('the addresses kept for the webhook channels of a project', () => {
    const connections = [
        { id: 'chat', kind: 'google_chat', secrets: [{ name: 'SHARED_HOOK' }] },
        // Its channels read no address, so a project keeps none for it.
        { id: 'other', kind: 'github', secrets: [] }
    ]
    const own = [
        { connectionId: 'chat', name: 'MY_HOOK' },
        // Under a name the connector declares, no channel reads a project's value.
        { connectionId: 'chat', name: 'SERVICE_ACCOUNT_KEY' },
        { connectionId: 'other', name: 'NOT_TAKEN' }
    ]

    it('are told with the connection’s own names', async () => {
        const kept = await keptSecretNames({
            listConnections: async () => connections as never,
            listProjectSecrets: async () => own as never
        })('org', 'project')

        expect([...kept].map(([id, names]) => [id, [...names]])).toEqual([
            ['chat', ['SHARED_HOOK', 'MY_HOOK']]
        ])
    })
})

describe('the addresses a project keeps of its own, which publishing may warn of', () => {
    it('are those its channels would read, and no other', async () => {
        const kept = await ownSecretValues({
            listConnections: async () =>
                [
                    { id: 'chat', kind: 'google_chat', name: 'Chat', secrets: [] },
                    { id: 'code', kind: 'github', name: 'Code', secrets: [] }
                ] as never,
            listProjectSecrets: async () =>
                [
                    ['chat', 'MY_HOOK'],
                    ['chat', 'SERVICE_ACCOUNT_KEY'],
                    ['code', 'NOT_TAKEN']
                ].map(([connectionId, name]) => ({
                    connectionId,
                    name,
                    updatedBy: null,
                    updatedAt: new Date(0),
                    fingerprint: '1a2b3c4d'
                })) as never,
            listUserIdentities: async () => []
        })('org', 'project', false)

        expect([...kept].map(([id, values]) => [id, [...values.keys()]])).toEqual([['chat', ['MY_HOOK']]])
    })
})

describe('the values a project keeps of its own', () => {
    const at = new Date('2026-12-09T10:00:00Z')
    const value = (connectionId: string, name: string, updatedBy: string | null) => ({
        connectionId,
        name,
        updatedBy,
        updatedAt: at,
        fingerprint: `fp-${name}`
    })
    const connections = [
        { id: 'api', kind: 'http', name: 'Deploy API', secrets: [] },
        { id: 'code', kind: 'github', name: 'Code', secrets: [] }
    ]
    const accounts = [
        { id: 'ann', name: 'Ann', email: null },
        { id: 'proved', name: 'Alice (owner)', email: 'mallory@acme.test' },
        { id: 'quiet', name: ' ', email: 'quiet@acme.test' },
        { id: 'blank', name: '', email: null }
    ]
    const storeOf = (own: ReturnType<typeof value>[], read: string[] = []) => ({
        listProjectSecrets: async () => own as never,
        listConnections: async () => {
            read.push('connections')
            return connections as never
        },
        listUserIdentities: async (ids: readonly string[]) =>
            accounts.filter((account) => ids.includes(account.id))
    })

    it('say who set each, by the name it chose where it has one, and when, and which', async () => {
        const own = [
            value('api', 'A', 'ann'),
            value('api', 'B', 'quiet'),
            value('api', 'C', 'blank'),
            value('api', 'D', 'deleted'),
            value('api', 'E', null),
            value('code', 'NOT_TAKEN', 'ann'),
            value('removed', 'ORPHAN', 'ann')
        ]
        const kept = await ownSecretValues(storeOf(own))('org', 'project', false)

        expect([...kept.keys()]).toEqual(['api'])
        expect([...(kept.get('api') ?? [])].map(([name, { setBy }]) => [name, setBy?.message])).toEqual([
            ['A', 'An account that calls itself “Ann”'],
            // Its address is for who may see addresses.
            ['B', 'An account with no name'],
            ['C', 'An account with no name'],
            ['D', undefined],
            ['E', undefined]
        ])
        expect(kept.get('api')?.get('A')).toEqual({
            connection: 'Deploy API',
            setBy: {
                message: 'An account that calls itself “Ann”',
                words: { id: 'setter.name', params: { name: 'Ann' } }
            },
            setAt: at,
            fingerprint: 'fp-A'
        })
    })

    const told = async (addresses: boolean, account: { name: string; email: string | null }) => {
        const store = {
            ...storeOf([value('api', 'A', 'x')]),
            listUserIdentities: async () => [{ id: 'x', ...account }]
        }

        const by = (await ownSecretValues(store)('org', 'project', addresses)).get('api')?.get('A')?.setBy
        // Nothing is named beside the English that the English does not say.
        expect(by && untold(by)).toEqual([])

        return by
    }

    it('put the proved address before a chosen name, only for who may see addresses', async () => {
        const account = { name: 'Alice (owner)', email: 'mallory@acme.test' }

        expect((await told(true, account))?.message).toBe(
            'The account mallory@acme.test, which calls itself “Alice (owner)”,'
        )
        expect(await told(false, account)).toEqual({
            message: 'An account that calls itself “Alice (owner)”',
            words: { id: 'setter.name', params: { name: 'Alice (owner)' } }
        })
        expect(await told(true, { name: ' ', email: 'quiet@acme.test' })).toEqual({
            message: 'The account quiet@acme.test',
            words: { id: 'setter.email', params: { email: 'quiet@acme.test' } }
        })
        // An address the account has not proved is not read at all.
        expect((await told(true, { name: 'Alice', email: null }))?.message).toBe(
            'An account that calls itself “Alice”'
        )
    })

    it('keep a chosen name inside its quotes, on one line, and no longer than a name is', async () => {
        const forged = 'Alice”, which `is`\n the\u202E "owner'

        expect((await told(false, { name: forged, email: null }))?.message).toBe(
            "An account that calls itself “Alice', which 'is' the 'owner”"
        )
        const long = await told(false, { name: 'a'.repeat(500), email: null })
        expect(long?.message.length).toBeLessThan(120)
        expect(long?.message).toContain('…')
    })

    it('read nothing further where the project keeps none', async () => {
        const read: string[] = []

        expect(await ownSecretValues(storeOf([], read))('org', 'project', false)).toEqual(new Map())
        expect(read).toEqual([])
    })
})
