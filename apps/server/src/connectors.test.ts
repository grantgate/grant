// SPDX-License-Identifier: Apache-2.0
// The connectors this server offers, and what an organization's connections can be used as (11 §2).

import { describe, expect, it } from 'vitest'
import { CONNECTORS, orgConnectionOf, orgConnections } from './connectors.ts'

describe('the connector registry', () => {
    it('reads what each kind can be used as from its manifest', () => {
        expect(orgConnectionOf('github', CONNECTORS)).toEqual({
            kind: 'github',
            capabilities: ['scm', 'executor', 'inbound', 'release_source'],
            executorKinds: ['github.workflow_dispatch'],
            offered: true
        })
        expect(orgConnectionOf('google_chat', CONNECTORS)).toEqual({
            kind: 'google_chat',
            capabilities: ['notifier', 'inbound'],
            executorKinds: [],
            offered: true
        })
    })

    it('lets a connection of a kind no longer offered be used as nothing, rather than be missing', () => {
        expect(orgConnectionOf('jenkins', CONNECTORS)).toEqual({
            kind: 'jenkins',
            capabilities: [],
            executorKinds: [],
            offered: false
        })
    })

    it("maps an organization's connections by id", async () => {
        const asked: string[] = []
        const connections = orgConnections({
            listConnectionKinds: async ({ orgId }) => {
                asked.push(orgId)
                return [
                    { id: 'c-1', kind: 'github' },
                    { id: 'c-2', kind: 'gone' }
                ] as never
            }
        })
        const map = await connections('org-1')

        expect(asked).toEqual(['org-1'])
        expect([...map.keys()]).toEqual(['c-1', 'c-2'])
        expect(map.get('c-1')?.executorKinds).toEqual(['github.workflow_dispatch'])
        expect(map.get('c-2')?.capabilities).toEqual([])
    })
})
