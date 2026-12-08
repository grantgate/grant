// SPDX-License-Identifier: Apache-2.0
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { applyChanges, diffConfig, mergeConfig } from './diff.ts'
import { mobile, web } from './examples.fixtures.ts'
import { parseConfig } from './parse.ts'
import type { ProjectConfig } from './schema.ts'

/** Property tests run hundreds of cases; a busy CI runner needs more than the default 5 s. */
const PROPERTY_TIMEOUT = 30_000

type Doc = Record<string, any>
const normalized = (doc: object) => parseConfig(doc).config as ProjectConfig
const edit = (base: object, change: (doc: Doc) => void): Doc => {
    const doc = JSON.parse(JSON.stringify(base)) as Doc
    change(doc)
    return doc
}
const brief = (doc: object, change: (doc: Doc) => void) =>
    diffConfig(doc, edit(doc, change)).map(({ pointer: _pointer, ...rest }) => rest)

describe('diffConfig', () => {
    const base = normalized(mobile)

    it('names array items by id, as in 03 §19.4', () => {
        expect(
            brief(base, (d) => {
                d.actions[0].executor.config.ref = 'main'
                d.rules.push({ ...d.rules[0], id: 'new-rule' })
                d.channels = []
            })
        ).toEqual([
            { op: 'replace', path: 'actions[ota].executor.config.ref', from: 'develop', to: 'main' },
            {
                op: 'add',
                path: 'rules[new-rule]',
                value: expect.objectContaining({ id: 'new-rule' }),
                after: 'otherwise-ota'
            },
            { op: 'remove', path: 'channels[releases]', value: expect.objectContaining({ id: 'releases' }) }
        ])
    })

    it('does not show later items as changed when one is inserted or moved', () => {
        expect(brief(base, (d) => d.actions.unshift({ ...d.actions[1], id: 'first' }))).toEqual([
            { op: 'add', path: 'actions[first]', value: expect.anything(), after: null }
        ])
        expect(brief(base, (d) => d.rules.reverse())).toEqual([
            {
                op: 'reorder',
                path: 'rules',
                from: ['new-runtime-native', 'otherwise-ota'],
                to: ['otherwise-ota', 'new-runtime-native']
            }
        ])
    })

    it('replaces lists of values and lists without ids as a whole', () => {
        expect(brief(base, (d) => d.actions[0].availability.environments.push('staging'))).toEqual([
            {
                op: 'replace',
                path: 'actions[ota].availability.environments',
                from: ['production'],
                to: ['production', 'staging']
            }
        ])
    })

    it('matches card templates by event, channel and release types', () => {
        const withCard = edit(
            base,
            (d) =>
                (d.cards = [
                    {
                        event: 'release.ready',
                        channel: null,
                        releaseTypes: ['mobile'],
                        blocks: [],
                        updateMode: 'in_place'
                    }
                ])
        )
        expect(brief(withCard, (d) => (d.cards[0].updateMode = 'thread'))).toEqual([
            {
                op: 'replace',
                path: 'cards[release.ready@*:mobile].updateMode',
                from: 'in_place',
                to: 'thread'
            }
        ])
    })

    it('finds nothing between equal documents', () => {
        expect(diffConfig(base, normalized(mobile))).toEqual([])
    })
})

/** Random edits of a normalized document, for property tests. */
const mutation = fc.oneof(
    fc.record({
        kind: fc.constant('label' as const),
        index: fc.nat(),
        text: fc.string({ minLength: 1, maxLength: 10 })
    }),
    fc.record({ kind: fc.constant('add' as const), index: fc.nat(), id: fc.stringMatching(/^[a-z]{3,8}$/) }),
    fc.record({ kind: fc.constant('remove' as const), index: fc.nat() }),
    fc.record({ kind: fc.constant('move' as const), from: fc.nat(), to: fc.nat() }),
    fc.record({
        kind: fc.constant('config' as const),
        index: fc.nat(),
        value: fc.jsonValue({ maxDepth: 2 })
    }),
    fc.record({ kind: fc.constant('env' as const), text: fc.string({ minLength: 1, maxLength: 10 }) })
)
type Mutation = typeof mutation extends fc.Arbitrary<infer T> ? T : never

function mutate(doc: Doc, mutations: Mutation[]): Doc {
    const out = JSON.parse(JSON.stringify(doc)) as Doc
    const template = JSON.parse(JSON.stringify(doc.actions[0]))
    for (const m of mutations) {
        const actions = out.actions as any[]
        const at = (index: number) => (actions.length === 0 ? -1 : index % actions.length)
        if (m.kind === 'label' && at(m.index) >= 0) {
            actions[at(m.index)].label = m.text
        } else if (m.kind === 'add' && !actions.some((a) => a.id === m.id)) {
            const item = { ...JSON.parse(JSON.stringify(template)), id: m.id }
            actions.splice(actions.length === 0 ? 0 : m.index % (actions.length + 1), 0, item)
        } else if (m.kind === 'remove' && at(m.index) >= 0) {
            actions.splice(at(m.index), 1)
        } else if (m.kind === 'move' && at(m.from) >= 0) {
            const [item] = actions.splice(at(m.from), 1)
            actions.splice(m.to % (actions.length + 1), 0, item)
        } else if (m.kind === 'config' && at(m.index) >= 0) {
            actions[at(m.index)].executor.config = { ...actions[at(m.index)].executor.config, extra: m.value }
        } else if (m.kind === 'env') {
            out.environments[0].name = m.text
        }
    }
    // Documents always go through JSON, which has no -0 or undefined.
    return JSON.parse(JSON.stringify(out))
}

describe('applyChanges', () => {
    const base = normalized(web) as Doc

    it('turns the old document into the new one', { timeout: PROPERTY_TIMEOUT }, () => {
        fc.assert(
            fc.property(fc.array(mutation, { maxLength: 8 }), (mutations) => {
                const after = mutate(base, mutations)
                expect(applyChanges(base, diffConfig(base, after))).toEqual(after)
            }),
            { numRuns: 300 }
        )
    })

    it('does not change its input', () => {
        const copy = JSON.parse(JSON.stringify(base))
        applyChanges(base, diffConfig(base, mutate(base, [{ kind: 'remove', index: 0 }])))
        expect(base).toEqual(copy)
    })
})

describe('mergeConfig', () => {
    const base = normalized(web) as Doc

    it('merges edits to different fields', () => {
        const ours = edit(base, (d) => (d.actions[0].label = 'Ship it'))
        const theirs = edit(base, (d) => {
            d.environments[1].policies.approvals.required = 2
            d.actions.push({ ...d.actions[2], id: 'smoke-2' })
            d.actions[0].guards.reasonRequired = true
        })
        const { merged, conflicts } = mergeConfig(base, ours, theirs)
        expect(conflicts).toEqual([])
        expect(merged).toMatchObject({
            environments: [{}, { policies: { approvals: { required: 2 } } }],
            actions: [{ label: 'Ship it', guards: { reasonRequired: true } }, {}, {}, { id: 'smoke-2' }]
        })
    })

    it('reports the same field changed differently on both sides', () => {
        const ours = edit(base, (d) => (d.actions[0].label = 'Ours'))
        const theirs = edit(base, (d) => (d.actions[0].label = 'Theirs'))
        const { merged, conflicts } = mergeConfig(base, ours, theirs)
        expect(merged).toBeUndefined()
        expect(conflicts.map((conflict) => conflict.path)).toEqual(['actions[deploy].label'])
    })

    it('does not confuse fields whose names start alike', () => {
        const ours = edit(base, (d) => (d.environments[1].policies.freeze = []))
        const theirs = edit(base, (d) => (d.environments[1].policies.freezeBehavior = 'break_glass'))
        const { merged, conflicts } = mergeConfig(base, ours, theirs)
        expect(conflicts).toEqual([])
        expect((merged as Doc).environments[1].policies).toMatchObject({
            freeze: [],
            freezeBehavior: 'break_glass'
        })
    })

    it('reports an edit inside an item the other side removed', () => {
        const ours = edit(base, (d) => (d.actions[1].label = 'Ours'))
        const theirs = edit(base, (d) => d.actions.splice(1, 1))
        expect(mergeConfig(base, ours, theirs).conflicts.map((conflict) => conflict.path)).toEqual([
            'actions[rollback]'
        ])
    })

    it('keeps an edit to an item the other side moved', () => {
        const ours = edit(base, (d) => (d.actions[2].label = 'Smoke'))
        const theirs = edit(base, (d) => d.actions.reverse())
        const { merged } = mergeConfig(base, ours, theirs)
        expect((merged as Doc).actions.map((a: Doc) => [a.id, a.label])).toEqual([
            ['smoke-check', 'Smoke'],
            ['rollback', 'Roll back'],
            ['deploy', 'Deploy']
        ])
    })

    it('satisfies the merge identities', { timeout: PROPERTY_TIMEOUT }, () => {
        fc.assert(
            fc.property(fc.array(mutation, { maxLength: 6 }), (mutations) => {
                const changed = mutate(base, mutations)
                expect(mergeConfig(base, changed, base)).toEqual({ merged: changed, conflicts: [] })
                expect(mergeConfig(base, base, changed)).toEqual({ merged: changed, conflicts: [] })
                expect(mergeConfig(base, changed, changed)).toEqual({ merged: changed, conflicts: [] })
            }),
            { numRuns: 200 }
        )
    })
})
