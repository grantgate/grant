// SPDX-License-Identifier: Apache-2.0
// What names each sentence of a finding about names, so that a page can say it in another language. That the
// English is what it was is the business of the other tests.

import { type ConfigIssue, SCHEMA_VERSION } from '@grantgate/config-model'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { checkConfig, checkRules, DEFAULT_GUARDRAILS } from './config-check.ts'

const HTTP = '0193f2c4-0000-7000-8000-0000000000aa'
const connections = new Map([
    [HTTP, { kind: 'http', capabilities: ['executor'], executorKinds: ['http.request'] }]
])

interface Written {
    shown?: string
    rule?: string
    /** What the rule does, when not the disabling of `deploy` alone. */
    effects?: Record<string, unknown>
    reason?: string
    route?: string
    mapping?: string
    header?: string
    title?: string
    card?: string
    environments?: string[]
    /** The field `meta`, JSON on one release type and text on another. */
    mixed?: boolean
}

const documentOf = ({
    shown,
    rule,
    effects = { disable: ['deploy'] },
    reason = 'No.',
    route,
    mapping,
    header,
    title,
    card,
    environments = ['staging'],
    mixed
}: Written) => ({
    schemaVersion: SCHEMA_VERSION,
    project: { slug: 'web', name: 'Web', defaultChannel: 'team' },
    variables: [{ key: 'REGION', value: 'eu' }],
    environments: [{ id: 'staging', name: 'Staging' }],
    releaseTypes: (mixed ? ['web', 'api'] : ['web']).map((id) => ({
        id,
        name: id,
        detection: { sources: [{ kind: 'api' }] },
        matching: { tagPattern: { value: `${id}-v*` } },
        fields: mixed
            ? [{ key: 'meta', label: 'Meta', type: id === 'web' ? 'json' : 'text', required: true }]
            : []
    })),
    actions: [
        {
            id: 'deploy',
            label: 'Deploy',
            availability: {
                releaseTypes: mixed ? ['web', 'api'] : ['web'],
                environments,
                ...(shown && { visibleWhen: shown })
            },
            executor: {
                connection: HTTP,
                kind: 'http.request',
                config: { path: '/go', ...(header && { headers: { 'x-thing': header } }) }
            },
            mapping: mapping ? { value: mapping } : {},
            result: title ? { titles: { succeeded: title } } : {}
        }
    ],
    rules: rule
        ? // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then` (03 §9)
          [{ id: 'gate', name: 'Gate', when: rule, then: effects, reason }]
        : [],
    channels: [{ id: 'team', kind: 'google_chat', target: 'spaces/AAAA' }],
    routing: route
        ? [
              { id: 'all', when: route, channels: ['team'], stop: true },
              { id: 'rest', when: 'true', channels: ['team'] }
          ]
        : [],
    cards: card ? [{ event: 'release.ready', blocks: [{ type: 'text', text: card }] }] : []
})

const context = { connections, guardrails: DEFAULT_GUARDRAILS }

/** The findings about names, with nothing told beside their English. */
function about(written: Written, transfer = false) {
    const { errors, warnings } = checkConfig(documentOf(written), { ...context, transfer })
    const found = [...errors, ...warnings].filter(({ code }) =>
        /^(CFG-(209|210|71[78])|TPL-|EXP-)/.test(code)
    )

    expect(found.flatMap(untold)).toEqual([])

    return found
}

/** The ids of a finding's sentences, and the English of those it quotes. */
const named = ({ words }: ConfigIssue) =>
    !words
        ? []
        : 'id' in words
          ? [words.id]
          : (words.message ?? []).map((each) => ('id' in each ? each.id : each.english))

describe('what names the sentences of a finding about names', () => {
    it('says why, what follows for a rule, and what to do', () => {
        const [finding] = about({ rule: 'release.fields.imag == "x"' })

        expect(named(finding as ConfigIssue)).toEqual([
            'field.none_rule',
            'condition.so.rule',
            'condition.effect.disabled',
            'field.add'
        ])
        expect(finding?.words).toMatchObject({
            message: [{}, { params: { fails: 'always' } }, { params: { actions: ['`deploy`'] } }, {}]
        })
    })

    it('names every effect a broken rule has, not the first alone', () => {
        const effects = {
            disable: ['deploy'],
            warn: ['deploy'],
            requireApproval: ['deploy'],
            recommend: 'deploy'
        }
        const [finding] = about({ rule: 'release.fields.imag == "x"', effects })

        expect(named(finding as ConfigIssue).filter((id) => id.startsWith('condition.effect.'))).toEqual([
            'condition.effect.disabled',
            'condition.effect.warned',
            'condition.effect.approval',
            'condition.effect.not_recommended'
        ])
    })

    it('says what else a route holds back', () => {
        const [finding] = about({ route: 'event.releas == "x"' })

        expect(named(finding as ConfigIssue)).toEqual([
            'name.none',
            'condition.so.route',
            'name.correct',
            'suggest.meant'
        ])
        expect(finding?.words).toMatchObject({
            message: [
                {},
                { params: { fails: 'always', held: 'both' } },
                {},
                { params: { name: 'event.release' } }
            ]
        })
    })

    it('names the sentences of a rule’s reason', () => {
        const [finding] = about({ rule: 'true', reason: '{{ release.tga }}' })

        expect(named(finding as ConfigIssue)).toEqual([
            'name.none',
            'condition.reason_so',
            'name.correct',
            'suggest.meant'
        ])
    })

    it('names what the compiler says before the namespace that was probably meant', () => {
        const [finding] = about({ mapping: '{{ relase.tag }}' })
        const [first, meant] = (finding as { words: { message: unknown[] } }).words.message

        expect(first).toEqual({ id: 'TPL-110.namespace', params: { name: 'relase' } })
        expect(meant).toEqual({ id: 'suggest.meant', params: { name: 'release' } })
    })

    it('keeps a header’s place before the sentences', () => {
        const [finding] = about({ header: '{{ release.tga }}' })

        expect(named(finding as ConfigIssue)).toEqual([
            'config.header_at',
            'name.none',
            'name.correct',
            'suggest.meant'
        ])
    })

    it.each([
        [{ mapping: '{{ release.nope }}' }, ['name.none', 'name.correct']],
        [
            { mapping: "{{ release.nope | default('x') }}" },
            ['name.none', 'template.always_default', 'name.correct']
        ],
        [{ title: '{{ inputs.a }}' }, ['result.no_input', 'result.renders', 'result.write_instead']],
        [
            { title: '{{ release.tga }}' },
            ['result.unknown', 'result.renders', 'name.correct', 'suggest.meant']
        ],
        [{ card: '{{ project.vars.REGON }}' }, ['CFG-718', 'suggest.meant']],
        [{ card: '{{ project.vars.colour }}' }, ['CFG-718']]
    ])('names what %o is told', (written, ids) => {
        expect(about(written).map(named)).toEqual([ids])
    })

    it('keeps them where a transfer only warns', () => {
        const [finding] = about({ mapping: '{{ release.nope }}' }, true)

        expect(finding).toMatchObject({ severity: 'warning', words: { message: [{ id: 'name.none' }, {}] } })
    })

    it('names a finding the rule tester asks for', () => {
        const config = checkConfig(documentOf({ rule: 'true' }), context).config
        const rules = config?.rules.map((rule) => ({ ...rule, when: 'release.nope == "x"' })) ?? []
        const found = checkRules({ ...(config as NonNullable<typeof config>), rules })

        expect(found.map(named)).toEqual([
            ['name.none', 'condition.so.rule', 'condition.effect.disabled', 'name.correct']
        ])
        expect(found.flatMap(untold)).toEqual([])
    })

    it('says how to guard a name too long to repeat', () => {
        const [finding] = about({ mixed: true, shown: `release.fields.meta.${'k'.repeat(70)} == "x"` })

        expect(named(finding as ConfigIssue)).toEqual([
            'field.scalar',
            'condition.so.action',
            'condition.guard_bare'
        ])
    })
})
