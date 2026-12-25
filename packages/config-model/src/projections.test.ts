// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { diffConfig } from './diff.ts'
import { minimal, web } from './examples.fixtures.ts'
import { cloneJson } from './json.ts'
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

    /** Compares two versions of the web example, each with `prepare` made to it first. */
    const touches = (
        edit: (d: Record<string, any>) => void,
        prepare: (d: Record<string, any>) => void = () => {}
    ) => {
        const first = parsed(web, prepare)
        const second = parsed(web, (d) => {
            prepare(d)
            edit(d)
        })
        return summarizeChanges(diffConfig(first, second), first, second).touchesProtected
    }

    const docs = { id: 'docs', connection: '${CONNECTION_GITHUB}', kind: 'github', repo: 'acme/docs' }
    const twoSources = (d: Record<string, any>) => d.sources.push({ ...docs })

    // A production workflow that names no repository or branch takes them from here (03 §8.4).
    it.each<[string, (d: Record<string, any>) => void]>([
        ['another repository', (d) => (d.sources[0].repo = 'acme/elsewhere')],
        ['another branch', (d) => (d.sources[0].defaultBranch = 'next')],
        ['another connection', (d) => (d.sources[0].connection = '${CONNECTION_OTHER}')],
        ['one added', (d) => d.sources.push({ ...docs, id: 'more' })],
        ['one removed', (d) => d.sources.pop()],
        ['a new order', (d) => d.sources.reverse()]
    ])('counts a change to the sources: %s', (_, edit) => {
        expect(touches(edit, twoSources)).toBe(true)
        expect(
            touches(edit, (d) => {
                twoSources(d)
                for (const env of d.environments) env.protected = false
            })
        ).toBe(false)
    })

    it('counts a new project name only where something sensitive reads it', () => {
        const rename = (d: Record<string, any>) => (d.project.name = 'other')
        const reading = (text: string) => (d: Record<string, any>) => (d.actions[0].mapping.service = text)

        expect(touches(rename)).toBe(false)
        expect(touches(rename, reading('{{ project.name }}'))).toBe(true)
        expect(touches(rename, reading('{{ project["name"] }}'))).toBe(true)
        expect(touches(rename, reading('{{ project | json }}'))).toBe(true)
        expect(touches(rename, reading('{{ project.vars.REGION }}'))).toBe(false)
        expect(touches(rename, reading('{{ project.slug }}'))).toBe(false)
        expect(touches(rename, (d) => (d.rules[0].when = 'project . name == "a"'))).toBe(true)
        expect(touches(rename, (d) => (d.routing[0].when = 'project.name == "a"'))).toBe(true)
    })

    it.each([
        ['a new line', '\n'],
        ['a tab', '\t'],
        ['a carriage return', '\r']
    ])('reads the project name with %s around it', (_, space) => {
        const rename = (d: Record<string, any>) => (d.project.name = 'other')
        const rule = (when: string) => (d: Record<string, any>) => (d.rules[0].when = when)
        const template = (text: string) => (d: Record<string, any>) => (d.actions[0].mapping.service = text)

        expect(touches(rename, rule(`true &&${space}project.name == "a"`))).toBe(true)
        expect(touches(rename, rule(`project${space}.name == "a"`))).toBe(true)
        expect(touches(rename, template(`{{${space}project.name }}`))).toBe(true)
        expect(touches(rename, template(`{{ project${space}}}`))).toBe(true)
        // Another field stays another field across the same space.
        expect(touches(rename, template(`{{${space}project.${space}vars.REGION }}`))).toBe(false)
    })

    it('counts every new slug while something reaches production, as a run sends it in its link', () => {
        const rename = (d: Record<string, any>) => (d.project.slug = 'other')

        expect(touches(rename)).toBe(true)
        expect(
            touches(rename, (d) => {
                for (const env of d.environments) env.protected = false
            })
        ).toBe(false)
    })

    // Publishing writes each environment's order, so another added or removed moves none of them.
    it('leaves alone an unprotected environment added before production', () => {
        const add = (d: Record<string, any>) => d.environments.unshift({ id: 'dev', name: 'Dev' })
        const published = before
        const draft = cloneJson(published) as Record<string, any>
        add(draft)
        const after = parsed(draft)

        expect(after.environments.find((env) => env.id === 'production')?.order).toBe(1)
        expect(summarizeChanges(diffConfig(published, after), published, after).touchesProtected).toBe(false)
        // Without the written orders production does move, and that counts.
        for (const env of draft.environments) delete env.order
        const moved = parsed(draft)
        expect(moved.environments.find((env) => env.id === 'production')?.order).toBe(2)
        expect(summarizeChanges(diffConfig(published, moved), published, moved).touchesProtected).toBe(true)
    })

    it('counts a release type that may change which one takes a production tag', () => {
        const another = (d: Record<string, any>) =>
            d.releaseTypes.push({ ...cloneJson(d.releaseTypes[0]), id: 'preview', name: 'Preview' })

        expect(touches((d) => d.releaseTypes.pop(), another)).toBe(true)
        expect(touches((d) => (d.releaseTypes[1].matching.tagPattern.value = 'p*'), another)).toBe(true)
        expect(touches((d) => (d.releaseTypes[1].matching.branches = ['next']), another)).toBe(true)
        expect(touches((d) => (d.releaseTypes[1].detection.sources[0].workflow = 'p.yml'), another)).toBe(
            true
        )
        expect(touches((d) => (d.releaseTypes[1].version = { scheme: 'none' }), another)).toBe(true)
        const twoWays = (d: Record<string, any>) => {
            another(d)
            d.releaseTypes[1].detection.sources.push({ kind: 'scm_tag', source: 'web' })
        }
        expect(touches((d) => d.releaseTypes[1].detection.sources.pop(), twoWays)).toBe(true)
        // A new one can take a production tag too, whose later announcement is then refused.
        expect(touches(another)).toBe(true)
        // Its name decides nothing.
        expect(touches((d) => (d.releaseTypes[1].name = 'Other'), another)).toBe(false)
        expect(
            touches(
                (d) => d.releaseTypes.pop(),
                (d) => {
                    another(d)
                    for (const env of d.environments) env.protected = false
                }
            )
        ).toBe(false)
        expect(
            touches(another, (d) => {
                for (const env of d.environments) env.protected = false
            })
        ).toBe(false)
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

        // Rules have no order field: a new order is the only change, and it decides which of them wins.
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
