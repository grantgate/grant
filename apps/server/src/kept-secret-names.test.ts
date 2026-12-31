// SPDX-License-Identifier: Apache-2.0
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

    it('say who set each, by name or else a proved address, and when, and which', async () => {
        const own = [
            value('api', 'A', 'ann'),
            value('api', 'B', 'quiet'),
            value('api', 'C', 'blank'),
            value('api', 'D', 'deleted'),
            value('api', 'E', null),
            value('code', 'NOT_TAKEN', 'ann'),
            value('removed', 'ORPHAN', 'ann')
        ]
        const kept = await ownSecretValues(storeOf(own))('org', 'project')

        expect([...kept.keys()]).toEqual(['api'])
        expect([...(kept.get('api') ?? [])].map(([name, { setBy }]) => [name, setBy])).toEqual([
            ['A', 'Ann'],
            ['B', 'quiet@acme.test'],
            ['C', undefined],
            ['D', undefined],
            ['E', undefined]
        ])
        expect(kept.get('api')?.get('A')).toEqual({
            connection: 'Deploy API',
            setBy: 'Ann',
            setAt: at,
            fingerprint: 'fp-A'
        })
    })

    it('read nothing further where the project keeps none', async () => {
        const read: string[] = []

        expect(await ownSecretValues(storeOf([], read))('org', 'project')).toEqual(new Map())
        expect(read).toEqual([])
    })
})
