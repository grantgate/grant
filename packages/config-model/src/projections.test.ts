// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { diffConfig } from './diff.ts'
import { minimal, web } from './examples.fixtures.ts'
import { parseConfig } from './parse.ts'
import { projectConfig, resultModeOf, summarizeChanges } from './projections.ts'
import type { ProjectConfig } from './schema.ts'

const GITHUB = '0193f2c4-0000-7000-8000-000000000001'
const parsed = (doc: object, edit: (d: Record<string, any>) => void = () => {}) => {
    const copy = JSON.parse(JSON.stringify(doc))
    edit(copy)
    return parseConfig(copy).config as ProjectConfig
}

describe('projectConfig', () => {
    it('projects what the engine and UI query (03 §22)', () => {
        const projections = projectConfig(parsed(web, (d) => (d.actions[0].executor.connection = GITHUB)))

        expect(projections.environments).toEqual([
            { environmentId: 'staging', name: 'Staging', orderIndex: 0, color: 'amber', protected: false },
            {
                environmentId: 'production',
                name: 'Production',
                orderIndex: 1,
                color: 'orange',
                protected: true
            }
        ])
        expect(projections.releaseTypes).toEqual([
            {
                releaseTypeId: 'image',
                name: 'Container image',
                sourceKinds: ['ci_run'],
                tagPattern: 'v*.*.*',
                tagSyntax: 'glob',
                versionScheme: 'semver'
            }
        ])
        expect(projections.actions[0]).toEqual({
            actionId: 'deploy',
            label: 'Deploy',
            style: 'primary',
            orderIndex: 0,
            executorKind: 'github.workflow_dispatch',
            connectionId: GITHUB,
            environmentIds: ['staging', 'production'],
            releaseTypeIds: ['image'],
            lockScope: 'environment',
            lockGroup: 'deploy'
        })
        expect(projections.actions[2]).toMatchObject({
            actionId: 'smoke-check',
            connectionId: null,
            lockGroup: 'smoke-check'
        })
        expect(projections.rules).toEqual([{ ruleId: 'breaking-migration', actionIds: ['deploy'] }])
        expect(projections.channels[0]).toEqual({
            channelId: 'releases',
            kind: 'slack',
            connectionId: null,
            target: '${RELEASES_CHANNEL}',
            mode: 'app'
        })
        expect(projections.connectionUsages).toEqual([
            { connectionId: GITHUB, path: 'actions[deploy].executor.connection' }
        ])
    })

    it('gives each action its executor’s default result mode', () => {
        const config = parsed(web)
        expect(config.actions.map(resultModeOf)).toEqual(['callback', 'callback', 'manual'])
        expect(resultModeOf(parsed(minimal).actions[0] as ProjectConfig['actions'][number])).toBe(
            'provider_status'
        )
    })
})

describe('summarizeChanges', () => {
    const before = parsed(web)
    const summary = (edit: (d: Record<string, any>) => void) => {
        const after = parsed(web, edit)
        return summarizeChanges(diffConfig(before, after), before, after)
    }

    it('counts changes', () => {
        expect(
            summary((d) => {
                d.environments[0].name = 'Stage'
                d.actions.push({
                    ...d.actions[2],
                    id: 'extra',
                    availability: { releaseTypes: ['image'], environments: ['staging'] }
                })
                d.rules = []
            })
        ).toMatchObject({ added: 1, removed: 1, changed: 1 })
    })

    it('flags changes that touch a protected environment', () => {
        expect(summary((d) => (d.environments[0].name = 'Stage')).touchesProtected).toBe(false)
        expect(summary((d) => (d.environments[1].policies.approvals.required = 0)).touchesProtected).toBe(
            true
        )
        expect(summary((d) => (d.actions[1].label = 'Revert')).touchesProtected).toBe(true)
        expect(summary((d) => (d.rules[0].reason = 'Careful')).touchesProtected).toBe(true)
        expect(summary((d) => (d.environments[0].protected = true)).touchesProtected).toBe(true)
    })

    it('counts where cards go and the secrets actions read, while anything is protected (12 §17.1)', () => {
        expect(summary((d) => (d.project.name = 'Shop')).touchesProtected).toBe(false)
        expect(summary((d) => (d.routing[0].when = 'true')).touchesProtected).toBe(true)
        expect(summary((d) => (d.channels[0].target = 'spaces/other')).touchesProtected).toBe(true)
        expect(summary((d) => (d.cards = [{ event: 'run.finished', blocks: [] }])).touchesProtected).toBe(
            true
        )
        expect(summary((d) => (d.project.defaultChannel = 'oncall')).touchesProtected).toBe(true)
        expect(summary((d) => (d.secrets = [{ name: 'DEPLOY_TOKEN' }])).touchesProtected).toBe(true)
        expect(summary((d) => d.actions.reverse()).touchesProtected).toBe(true)

        // What protected environments and sensitive actions read without naming it by id.
        expect(summary((d) => (d.project.timezone = 'Pacific/Kiritimati')).touchesProtected).toBe(true)
        expect(summary((d) => (d.variables = [{ key: 'FREEZE', value: 'off' }])).touchesProtected).toBe(true)
        expect(summary((d) => (d.releaseTypes[0].matching.tagPattern.value = 'x*')).touchesProtected).toBe(
            true
        )
        // Moving staging before production by its order field, as a new array position would.
        expect(summary((d) => (d.environments[0].order = 5)).touchesProtected).toBe(true)

        // Rules have no order field: a new order is the only change, and it decides which rule wins.
        const twoRules = (d: Record<string, any>) =>
            d.rules.push({
                id: 'second',
                name: 'Second',
                when: 'true',
                then: { warn: ['rollback'] },
                reason: 'x'
            })
        const ruled = parsed(web, twoRules)
        const reordered = parsed(web, (d) => {
            twoRules(d)
            d.rules.reverse()
        })
        expect(summarizeChanges(diffConfig(ruled, reordered), ruled, reordered).touchesProtected).toBe(true)

        // A list inside an action that reaches only staging is that action's business.
        const notify = (d: Record<string, any>) =>
            d.actions.push({
                id: 'notify',
                label: 'Notify',
                availability: { releaseTypes: ['image'], environments: ['staging'] },
                executor: { kind: 'manual.checklist' },
                result: { mode: 'manual' },
                inputs: [
                    { key: 'a', label: 'A', type: 'text' },
                    { key: 'b', label: 'B', type: 'text' }
                ]
            })
        const withNotify = parsed(web, notify)
        const reversed = parsed(web, (d) => {
            notify(d)
            d.actions.at(-1).inputs.reverse()
        })
        expect(summarizeChanges(diffConfig(withNotify, reversed), withNotify, reversed)).toMatchObject({
            changed: expect.any(Number),
            touchesProtected: false
        })

        // Nothing protected: delivery is nobody's guard.
        const open = (d: Record<string, any>) => {
            for (const env of d.environments) {
                env.protected = false
                delete env.policies
            }
        }
        const unprotected = parsed(web, open)
        const changed = parsed(web, (d) => {
            open(d)
            d.routing[0].when = 'true'
            d.channels[0].target = 'spaces/other'
        })
        expect(
            summarizeChanges(diffConfig(unprotected, changed), unprotected, changed).touchesProtected
        ).toBe(false)
    })
})
