// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// What reads a variable, held to the check that publishes.

import { checkConfig } from '@grantgate/core'
import { describe, expect, it } from 'vitest'
import { keyed } from './draft-document.ts'
import { type Part, variableUses } from './variable-facts.ts'

const HTTP = '11111111-1111-4111-8111-111111111111'
const CHAT = '33333333-3333-4333-8333-333333333333'
const connections = new Map([
    [HTTP, { kind: 'http', capabilities: ['executor'], executorKinds: ['http.request'] }],
    [CHAT, { kind: 'google_chat', capabilities: ['notifier'] }]
])

let made = 0
const held = <T>(document: T) =>
    keyed(document, () => {
        made += 1
        return `k${made}`
    }) as T

const base = () => ({
    schemaVersion: 1,
    project: { slug: 'web', name: 'Web' },
    environments: [{ id: 'production', name: 'Production', color: 'orange' }],
    releaseTypes: [
        {
            id: 'release',
            name: 'Release',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'v*' } }
        }
    ]
})

const action = (over: Record<string, unknown> = {}) => ({
    id: 'deploy',
    label: 'Deploy',
    availability: { releaseTypes: ['release'], environments: ['production'] },
    executor: { kind: 'http.request', connection: HTTP, config: { path: '/run' } },
    ...over
})
const withAction = (over: Record<string, unknown>) => ({ ...base(), actions: [action(over)] })
const withInput = (input: Record<string, unknown>) =>
    withAction({ inputs: [{ key: 'note', label: 'Note', type: 'text', ...input }] })
const sending = (config: Record<string, unknown>) =>
    withAction({ executor: { kind: 'http.request', connection: HTTP, config } })
const checklist = (config: Record<string, unknown>) =>
    withAction({
        executor: {
            kind: 'manual.checklist',
            config: { instructions: 'Do it', items: [{ id: 'one', text: 'One' }], ...config }
        }
    })
const withRule = (over: Record<string, unknown>) => ({
    ...base(),
    actions: [action()],
    rules: [
        { id: 'careful', name: 'Careful', when: 'true', then: { warn: ['deploy'] }, reason: 'x', ...over }
    ]
})
const routed = (when: string) => ({
    ...base(),
    channels: [{ id: 'team', kind: 'google_chat', connection: CHAT, target: 'spaces/A' }],
    routing: [{ id: 'all', when, channels: ['team'] }]
})

/** Each place a condition or a template stands, holding `text`. */
const TEMPLATES: Record<string, [Part, (text: string) => unknown]> = {
    'what is sent': ['mapping', (text) => withAction({ mapping: { note: text } })],
    'what is sent, in a list': ['mapping', (text) => withAction({ mapping: { notes: ['a', text] } })],
    'what is sent, in a list of objects': [
        'mapping',
        (text) => withAction({ mapping: { notes: [{ text }] } })
    ],
    'a path': ['settings', (text) => sending({ path: `/run/${text}` })],
    'a header': ['settings', (text) => sending({ path: '/run', headers: { 'X-Note': text } })],
    'checklist instructions': ['settings', (text) => checklist({ instructions: `Read ${text}` })],
    'a checklist item': ['settings', (text) => checklist({ items: [{ id: 'one', text: `Read ${text}` }] })],
    'a checklist item with nothing else': ['settings', (text) => checklist({ items: [{ id: 'one', text }] })],
    'a result title': ['result', (text) => withAction({ result: { titles: { succeeded: text } } })],
    'a result note': ['result', (text) => withAction({ result: { note: text } })],
    'a rule reason': ['reason', (text) => withRule({ reason: text })],
    'a card': [
        'card',
        (text) => ({ ...base(), cards: [{ event: 'run.started', blocks: [{ type: 'text', text }] }] })
    ],
    'an issue link': [
        'issueUrl',
        (text) => {
            const document = base() as Record<string, any>
            document.releaseTypes[0].enrich = {
                issues: { pattern: 'A-\\d+', urlTemplate: `https://issues.acme.test/${text}` }
            }
            return document
        }
    ]
}

const CONDITIONS: Record<string, [Part, (condition: string) => unknown]> = {
    'when an action is shown': [
        'visible',
        (condition) =>
            withAction({
                availability: {
                    releaseTypes: ['release'],
                    environments: ['production'],
                    visibleWhen: condition
                }
            })
    ],
    'when an input is shown': ['inputVisible', (condition) => withInput({ visibleWhen: condition })],
    'a rule': ['when', (condition) => withRule({ when: condition })],
    'a route': ['route', (condition) => routed(condition)]
}

const FORMS = [
    'project.vars.GONE == "x"',
    'project.vars["GONE"] == "x"',
    'project.vars.GONE.startsWith("a")',
    'project.vars.GONE == null',
    'project.vars.GONE != null',
    'has(project.vars.GONE)',
    '!has(project.vars.GONE)',
    '"GONE" in project.vars',
    'has(project.vars.GONE) && project.vars.GONE == "x"',
    'has(project.vars.GONE) ? project.vars.GONE == "x" : true',
    'true || project.vars.GONE == "x"',
    'false && project.vars.GONE == "x"',
    'project.name == "Web" || project.vars.GONE == "x"',
    'project.name == "Web" && project.vars.GONE == "x"'
]

const found = (document: unknown) =>
    (variableUses(held(document)).named.get('GONE') ?? []).map((text) => text.part)

/** Whether publishing has anything to say about the name `GONE`, which no variable has. */
function noticed(document: unknown) {
    const { errors, warnings } = checkConfig(document, { connections, guardrails: {}, requireBound: true })

    return [...errors, ...warnings].some((issue) => issue.message.includes('GONE'))
}

describe('what reads a variable', () => {
    it.each(
        Object.entries(TEMPLATES).flatMap(([place, [part, make]]) =>
            ['{{ project.vars.GONE }}', '{{ project.vars["GONE"] | default("y") }}'].map(
                (text) => [place, text, part, make] as const
            )
        )
    )('finds it in %s as %s', (_, text, part, make) => {
        expect(found(make(text))).toEqual([part])
    })

    it.each(
        Object.entries(CONDITIONS).flatMap(([place, [part, make]]) =>
            FORMS.map((form) => [place, form, part, make] as const)
        )
    )('finds it in %s as %s', (_, form, part, make) => {
        expect(found(make(form))).toEqual([part])
    })

    // Publishing reads these texts too: it says so of a name that is not there.
    it.each([
        ['what is sent', TEMPLATES['what is sent']],
        ['a header', TEMPLATES['a header']],
        ['a checklist item', TEMPLATES['a checklist item']],
        ['a result note', TEMPLATES['a result note']],
        ['a rule reason', TEMPLATES['a rule reason']]
    ])('is noticed by publishing too in %s', (_, place) => {
        expect(noticed(place?.[1]('{{ project.vars.GONE }}'))).toBe(true)
    })

    it('finds it in the default of an input', () => {
        expect(found(withInput({ default: { expr: 'project.vars.GONE' } }))).toEqual(['inputDefault'])
    })

    it('is not misled by the name written as text, or read nowhere', () => {
        const uses = variableUses(
            held({
                ...base(),
                actions: [
                    action({
                        label: '{{ project.vars.LABEL }}',
                        description: 'project.vars.DESCRIBED',
                        executor: {
                            kind: 'manual.checklist',
                            config: { instructions: 'project.vars.PROSE', other: '{{ project.vars.UNUSED }}' }
                        },
                        mapping: { note: '{{ project.vars.UNSENT }}' },
                        inputs: [
                            { key: 'a', label: 'A', type: 'text', default: '{{ project.vars.LITERAL }}' }
                        ]
                    })
                ],
                rules: [
                    { id: 'r', name: 'R', when: 'release.tag == "project.vars.TEXT"', reason: '\\{{ x }}' }
                ]
            })
        )

        expect([...uses.named.keys()]).toEqual([])
        expect(uses.unnamed).toEqual([])
        expect(uses.unread).toEqual([])
    })

    it('counts a text once however often it reads the name', () => {
        const document = withAction({ mapping: { note: '{{ project.vars.A }} {{ project.vars.A }}' } })

        expect(variableUses(held(document)).named.get('A')).toHaveLength(1)
    })

    it.each([
        ['a whole map in a condition', withRule({ when: 'size(project.vars) > 0' })],
        ['a name worked out', withRule({ when: 'project.vars[release.tag] == "x"' })],
        ['a search of the names', withRule({ when: 'project.vars.exists(k, k == "A")' })],
        ['the whole map in a template', withAction({ mapping: { all: '{{ project.vars | json }}' } })],
        ['the whole project', withAction({ mapping: { all: '{{ project | json }}' } })]
    ])('says of %s that which variable it reads is not known', (_, document) => {
        const uses = variableUses(held(document))

        expect(uses.unnamed).toHaveLength(1)
        expect(uses.unread).toEqual([])
    })

    it.each([
        ['a condition that does not compile', withRule({ when: 'project.vars.A ==' }), 'when'],
        ['a template that does not close', withRule({ reason: '{{ project.vars.A' }), 'reason'],
        ['a condition that is no text', withRule({ when: { all: true } }), 'when'],
        ['actions that are no list', { ...base(), actions: {} }, 'visible'],
        ['a rule that is no object', { ...base(), rules: ['x'] }, 'when'],
        ['inputs that are no list', withAction({ inputs: 'none' }), 'inputVisible']
    ])('says where it cannot read: %s', (_, document, part) => {
        const uses = variableUses(held(document))

        expect(uses.unread.map((place) => place.part)).toEqual([part])
    })

    it.each([undefined, null, 'text', 7, [], { actions: [null] }, { cards: [{ blocks: 'x' }] }])(
        'takes a document of any shape: %j',
        (document) => {
            expect(() => variableUses(held(document))).not.toThrow()
        }
    )
})
