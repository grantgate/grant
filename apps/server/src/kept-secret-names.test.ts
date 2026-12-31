// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { keptSecretNames } from './kept-secret-names.ts'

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
