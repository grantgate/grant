// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// What reads a variable, and what publishing says once it is gone, held to the check that publishes.

import { checkConfig } from '@grantgate/core'
import { parseTemplate } from '@grantgate/expression'
import { describe, expect, it, vi } from 'vitest'
import { keyed, withValue } from './draft-document.ts'
import { holdsCredential, type Part, renamed, renamer, variableUses, whenMissing } from './variable-facts.ts'

vi.mock('@grantgate/expression', async (original) => {
    const real = await original<typeof import('@grantgate/expression')>()

    return { ...real, parseTemplate: vi.fn(real.parseTemplate) }
})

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
    ],
    'where the options of an input come from': [
        'remote',
        (text) =>
            withInput({
                type: 'select',
                options: {
                    remote: {
                        url: `https://api.acme.test/${text}`,
                        itemsPath: 'items',
                        valueField: 'id',
                        labelField: 'name'
                    }
                }
            })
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

/** What publishing says about the name `GONE`: an error, a warning, or nothing. */
function published(document: unknown) {
    const { errors, warnings } = checkConfig(document, { connections, guardrails: {}, requireBound: true })
    // A checklist item left with no words is refused without the name being said.
    const names = (list: typeof errors) =>
        list.some((issue) => issue.message.includes('GONE') || issue.code === 'TPL-111')

    return names(errors) ? 'stops' : names(warnings) ? 'warns' : 'silent'
}

const judged = (document: unknown) => {
    const texts = variableUses(held(document)).named.get('GONE') ?? []

    return texts.map((text) => [text.part, whenMissing(text, 'GONE')])
}

describe('what reads a variable', () => {
    it.each(
        Object.entries(TEMPLATES).flatMap(([place, [part, make]]) =>
            [
                '{{ project.vars.GONE }}',
                '{{ project.vars["GONE"] }}',
                '{{ project.vars.GONE | default("y") }}',
                '{{ project.vars.GONE | default("") }}'
            ].map((text) => [place, text, part, make] as const)
        )
    )('finds it in %s as %s, and says what publishing says', (_, text, part, make) => {
        const document = make(text)

        expect(judged(document)).toEqual([[part, published(document)]])
    })

    it.each(
        Object.entries(CONDITIONS).flatMap(([place, [part, make]]) =>
            FORMS.map((form) => [place, form, part, make] as const)
        )
    )('finds it in %s as %s, and says what publishing says', (_, form, part, make) => {
        const document = make(form)

        expect(judged(document)).toEqual([[part, published(document)]])
    })

    it.each(['project.vars.GONE', 'has(project.vars.GONE) ? project.vars.GONE : "y"'])(
        'finds it in the default of an input as %s, and says what publishing says',
        (expr) => {
            const document = withInput({ default: { expr } })

            expect(judged(document)).toEqual([['inputDefault', published(document)]])
            expect(published(document)).toBe('warns')
        }
    )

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

describe('renaming a variable', () => {
    const read = (source: string, cel = false, to = 'LINK') =>
        renamed(
            {
                ...{ owner: { kind: 'rule', key: 'k', id: 'r', name: 'R' }, part: 'when' },
                path: [],
                rest: [],
                source,
                context: cel ? 'rule.when' : 'rule.reason',
                cel
            },
            'URL',
            to
        )

    it.each([
        ['{{ project.vars.URL }}', '{{ project.vars.LINK }}'],
        ['{{project.vars["URL"]|default("URL")}} URL', '{{project.vars["LINK"]|default("URL")}} URL'],
        ['project.vars.URL {{ project.vars.URL }}', 'project.vars.URL {{ project.vars.LINK }}'],
        ['{{ project.vars.URL }}{{ project.vars.URL_2 }}', '{{ project.vars.LINK }}{{ project.vars.URL_2 }}'],
        ['\\{{ project.vars.URL }}', '\\{{ project.vars.URL }}'],
        ['{{ project.vars.STORE_URL }}', '{{ project.vars.STORE_URL }}']
    ])('writes the new name in %s only where it is read', (source, out) => {
        expect(read(source)).toBe(out)
    })

    it.each([
        ['project.vars.URL == "project.vars.URL"', 'project.vars.LINK == "project.vars.URL"'],
        ['project.vars["URL"] != project . vars . URL', 'project.vars["LINK"] != project . vars . LINK'],
        ['"URL" in project.vars && release.tag == "URL"', '"LINK" in project.vars && release.tag == "URL"'],
        ['has(project.vars.URL) // URL', 'has(project.vars.LINK) // URL'],
        ['project.vars.URL_2 == release.fields.URL', 'project.vars.URL_2 == release.fields.URL']
    ])('writes it in the condition %s only where it is read', (source, out) => {
        expect(read(source, true)).toBe(out)
    })

    it('reads a text once before and once after for a name, however often the old one stands in it', () => {
        const reason = '{{ project.vars.A }} A '.repeat(20)
        const document = held({ rules: [{ id: 'r', when: 'true', reason }] })
        const rewrite = renamer(document, variableUses(document).named.get('A') ?? [], 'A')

        vi.mocked(parseTemplate).mockClear()
        expect(rewrite('LONGER').edits[0]?.value).toBe('{{ project.vars.LONGER }} A '.repeat(20))
        expect(parseTemplate).toHaveBeenCalledTimes(2)
    })

    it('leaves a read whose name is written with escapes, before a new name is typed too', () => {
        const source = 'project.vars["\\u0055RL"] == "a"'
        // Judged against itself, as the dialog does until a name is typed, and against another.
        expect(read(source, true, 'URL')).toBeUndefined()
        expect(read(source, true)).toBeUndefined()
    })

    it('leaves a text that cannot be read', () => {
        expect(read('project.vars.URL ==', true)).toBeUndefined()
        expect(read('{{ project.vars.URL')).toBeUndefined()
    })

    it.each(
        [...Object.entries(TEMPLATES), ...Object.entries(CONDITIONS)].map(
            ([place, [, make]]) => [place, make] as const
        )
    )('leaves nothing for publishing to say after renaming in %s', (place, make) => {
        const condition = place in CONDITIONS
        const document = held({
            ...(make(condition ? 'project.vars.GONE == "x"' : '{{ project.vars.GONE }}') as object),
            variables: [{ key: 'KEPT', value: 'y' }]
        }) as Record<string, unknown>
        const reading = variableUses(document).named.get('GONE') ?? []
        const { edits, left } = renamer(document, reading, 'GONE')('KEPT')
        const written = edits.reduce<unknown>((out, { path, value }) => withValue(out, path, value), document)

        expect(left).toEqual([])
        expect(variableUses(written).named.get('KEPT')).toHaveLength(1)
        expect(variableUses(written).named.has('GONE')).toBe(false)
        expect(published(written)).toBe('silent')
    })
})

describe('a value that is no place for a variable', () => {
    // The shapes only: nothing here is a key or a token of anything.
    it.each([
        '-----BEGIN PRIVATE KEY-----',
        'https://chat.googleapis.com/v1/spaces/EXAMPLE/messages?key=example&token=example',
        'https://hooks.slack.com/services/EXAMPLE/EXAMPLE/example',
        'https://hooks.slack.com/triggers/EXAMPLE/0/example',
        'https://discord.com/api/webhooks/0/example',
        'https://ptb.discordapp.com/api/v10/webhooks/0/example',
        'https://acme.webhook.office.com/webhookb2/example@example/IncomingWebhook/example/example',
        'https://outlook.office.com/webhook/example@example/IncomingWebhook/example/example',
        'https://prod-1.eastus.logic.azure.com:443/workflows/example/triggers/manual/paths/invoke?sig=example',
        'https://example.environment.api.powerplatform.com/powerautomate/automations/x?sp=1&sig=example',
        'Post to https://hooks.slack.com/services/EXAMPLE/EXAMPLE/example when done'
    ])('is told of: %s', (value) => {
        expect(holdsCredential(value)).toBe(true)
    })

    it('looks for an address only as far as a variable could ever reach', () => {
        const address = 'https://hooks.slack.com/services/EXAMPLE/EXAMPLE/example'

        expect(holdsCredential(`${' '.repeat(2048 - address.length)}${address}`)).toBe(true)
        expect(holdsCredential(`${' '.repeat(5000)}${address}`)).toBe(false)
    })

    it.each([
        '',
        'https://store.acme.test/hooks?token=',
        'https://chat.googleapis.com/v1/spaces/EXAMPLE',
        'https://hooks.slack.com/services/…',
        'https://discord.com/channels/0/0',
        'https://acme.webhook.office.com/',
        'https://prod-1.eastus.logic.azure.com/workflows/example'
    ])('is let be: %s', (value) => {
        expect(holdsCredential(value)).toBe(false)
    })
})
