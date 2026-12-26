// SPDX-License-Identifier: Apache-2.0
// The connectors this server offers, and what an organization's connections can be used as (11 §2).

import { EXECUTOR_CAPABILITIES } from '@grantgate/config-model'
import { manifest as manualChecklist } from '@grantgate/connector-manual'
import type { ConnectorModule } from '@grantgate/connector-sdk'
import { createTestContext } from '@grantgate/connector-sdk/testing'
import { describe, expect, it } from 'vitest'
import {
    CONNECTORS,
    EXECUTOR_CHECKS,
    executorChecks,
    LOCAL_EXECUTORS,
    logExecutorChecksTo,
    MODULES,
    orgConnectionOf,
    orgConnections,
    RUNNABLE_EXECUTORS,
    runnableExecutors,
    runsLocally
} from './connectors.ts'

/** Every manifest this server knows, offered or not. The checklist declares its executor before it can run it. */
const KNOWN = [...CONNECTORS.values(), manualChecklist]

describe('the connector registry', () => {
    it('reads what each kind can be used as from its manifest', () => {
        expect(orgConnectionOf('github', CONNECTORS)).toEqual({
            kind: 'github',
            capabilities: ['scm', 'executor', 'inbound', 'release_source'],
            executorKinds: ['github.workflow_dispatch'],
            offered: true
        })
        expect(orgConnectionOf('http', CONNECTORS)).toEqual({
            kind: 'http',
            capabilities: ['executor'],
            executorKinds: ['http.request'],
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

// Configuration is checked against EXECUTOR_CAPABILITIES (03 §8.4), not against the manifests, so the two
// are compared here: a result mode offered by one and refused by the other would be a trap in the builder.
describe('executor declarations', () => {
    it.each(KNOWN.map((manifest) => [manifest.id, manifest] as const))(
        '%s declares its executors the way configuration checks assume',
        (_id, manifest) => {
            const declared = manifest.executors ?? []
            expect(declared.length > 0).toBe(manifest.capabilities.includes('executor'))

            for (const executor of declared) {
                const assumed = EXECUTOR_CAPABILITIES[executor.kind]
                expect(executor.resultModes).toEqual(assumed.modes)
                expect(executor.defaultResultMode).toBe(assumed.modes[0])
                expect(executor.mapping.target === 'none').toBe(assumed.mapping === null)
                expect(manifest.connection !== undefined).toBe(assumed.connection)
            }
        }
    )
})

describe('the settings checks (CFG-502)', () => {
    it('has one for every executor declared, the checklist that no connection offers included', () => {
        const declared = KNOWN.flatMap(
            (manifest) => manifest.executors?.map((executor) => executor.kind) ?? []
        )

        expect([...EXECUTOR_CHECKS.keys()].sort()).toEqual(declared.sort())
    })

    // Core says only that the check could not be made, and keeps nothing of what was thrown.
    it('leaves the operator the kind and class of a check that throws, and nothing it said', () => {
        const logged: unknown[] = []
        const thrown = new TypeError('the settings held token-1')
        const faulty = {
            validators: {
                'http.request': () => {
                    throw thrown
                }
            }
        } as unknown as ConnectorModule

        logExecutorChecksTo({ error: (...line) => logged.push(line) })

        const check = executorChecks([faulty]).get('http.request')

        expect(() => check?.({ config: {}, mappingKeys: [] })).toThrow(thrown)
        expect(logged).toEqual([[{ kind: 'http.request', errorName: 'TypeError' }, expect.any(String)]])
        expect(JSON.stringify(logged)).not.toContain('token-1')
    })
})

// What publish takes as runnable (CFG-506) is read from the connectors a run is sent by.
describe('the executors the server can run', () => {
    it('are its own and those its connectors declare', () => {
        expect([...RUNNABLE_EXECUTORS].sort()).toEqual([
            'github.workflow_dispatch',
            'http.request',
            'manual.checklist'
        ])
        expect([...runnableExecutors([])]).toEqual([...LOCAL_EXECUTORS])
    })

    it.each([...MODULES])('has in %s an executor for each kind its manifest declares', (_id, module) => {
        const executors = module.create(createTestContext()).executors ?? {}
        const declared = module.manifest.executors?.map(({ kind }) => kind) ?? []

        expect(Object.keys(executors).sort()).toEqual(declared.sort())
    })

    it('tells the kinds it runs itself from those a connector sends', () => {
        expect(runsLocally('manual.checklist')).toBe(true)
        expect(runsLocally('http.request')).toBe(false)
        expect(runsLocally('grant.internal')).toBe(false)
    })
})
