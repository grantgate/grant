// SPDX-License-Identifier: Apache-2.0
// What names each sentence of a finding about names, so that a page can say it in another language. That the
// English is what it was is the business of the other tests.

import { type ConfigIssue, SCHEMA_VERSION } from '@grantgate/config-model'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { checkConfig, DEFAULT_GUARDRAILS } from './config-check.ts'

const HTTP = '0193f2c4-0000-7000-8000-0000000000aa'
const connections = new Map([
    [HTTP, { kind: 'http', capabilities: ['executor'], executorKinds: ['http.request'] }]
])

interface Written {
    mapping?: string
    header?: string
    title?: string
    card?: string
}

const documentOf = ({ mapping, header, title, card }: Written) => ({
    schemaVersion: SCHEMA_VERSION,
    project: { slug: 'web', name: 'Web', defaultChannel: 'team' },
    variables: [{ key: 'REGION', value: 'eu' }],
    environments: [{ id: 'staging', name: 'Staging' }],
    releaseTypes: [
        {
            id: 'web',
            name: 'Web',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'web-v*' } }
        }
    ],
    actions: [
        {
            id: 'deploy',
            label: 'Deploy',
            availability: { releaseTypes: ['web'], environments: ['staging'] },
            executor: {
                connection: HTTP,
                kind: 'http.request',
                config: { path: '/go', ...(header && { headers: { 'x-thing': header } }) }
            },
            mapping: mapping ? { value: mapping } : {},
            result: title ? { titles: { succeeded: title } } : {}
        }
    ],
    channels: [{ id: 'team', kind: 'google_chat', target: 'spaces/AAAA' }],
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
    it('quotes the compiler before the namespace that was probably meant', () => {
        const [finding] = about({ mapping: '{{ relase.tag }}' })
        const [quoted, meant] = (finding as { words: { message: unknown[] } }).words.message

        expect(quoted).toEqual({ english: expect.stringMatching(/relase.*\.$/) })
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
})
