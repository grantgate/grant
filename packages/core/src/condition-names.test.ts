// SPDX-License-Identifier: Apache-2.0
// The names conditions read, judged as a draft is. That the values agree is checked in apps/server.

import { SCHEMA_VERSION } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { checkConfig, DEFAULT_GUARDRAILS } from './config-check.ts'

const HTTP = '0193f2c4-0000-7000-8000-0000000000aa'
const connections = new Map([
    [HTTP, { kind: 'http', capabilities: ['executor'], executorKinds: ['http.request'] }]
])

/** A field's key, whether it is required, its type and its default. */
type Declared = [string, boolean, string?, string?]

const releaseType = (id: string, fields: Declared[]) => ({
    id,
    name: id,
    detection: { sources: [{ kind: 'api' }] },
    matching: { tagPattern: { value: `${id}-v*` } },
    fields: fields.map(([key, required, type = 'text', filled]) => ({
        key,
        label: key,
        type,
        required,
        ...(filled !== undefined && { default: filled })
    }))
})

const options = { static: [{ value: 'a', label: 'A' }] }

const inputs = [
    { key: 'ticket', label: 'Ticket', type: 'text' },
    { key: 'tags', label: 'Tags', type: 'multiselect', options },
    { key: 'where', label: 'Where', type: 'environment' },
    { key: 'owner', label: 'Owner', type: 'user', required: true },
    { key: 'api_key', label: 'Key', type: 'secret' }
]

const action = (id: string, availability: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
    id,
    label: id,
    availability: { releaseTypes: ['web'], environments: ['staging'], ...availability },
    executor: { connection: HTTP, kind: 'http.request', config: { path: '/go' } },
    ...more
})

interface Change {
    /** `visibleWhen` of the action `deploy`. */
    shown?: string
    /** `visibleWhen` of an input of `deploy`. */
    asked?: string
    /** A rule's condition, what it does and where it applies. */
    rule?: string
    does?: Record<string, unknown>
    appliesTo?: Record<string, string[]>
    route?: string
    /** `default.expr` of an input. */
    start?: string
    environments?: string[]
    statuses?: string[]
}

function documentOf({
    shown,
    asked,
    rule,
    does = { disable: ['deploy'] },
    appliesTo,
    route,
    start,
    environments = ['staging'],
    statuses = ['ready']
}: Change) {
    return {
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web' },
        variables: [{ key: 'REGION', value: 'eu' }],
        environments: [{ id: 'staging', name: 'Staging' }],
        releaseTypes: [
            releaseType('web', [
                ['image', true],
                ['note', false],
                ['meta', false, 'json'],
                ['only_web', true],
                ['filled', false, 'text', '{{ release.tag }}'],
                ['blank', false, 'text', '']
            ]),
            releaseType('api', [['image', true]])
        ],
        actions: [
            action(
                'deploy',
                { environments, releaseStatuses: statuses, ...(shown && { visibleWhen: shown }) },
                {
                    inputs: [
                        ...inputs,
                        {
                            key: 'extra',
                            label: 'Extra',
                            type: 'text',
                            ...(asked && { visibleWhen: asked }),
                            ...(start && { default: { expr: start } })
                        }
                    ]
                }
            ),
            action('notify', { releaseTypes: ['api'], environments: [] })
        ],
        // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then` (03 §9)
        rules: rule ? [{ id: 'gate', name: 'Gate', when: rule, then: does, appliesTo, reason: 'No.' }] : [],
        channels: [{ id: 'team', kind: 'google_chat', target: 'spaces/AAAA' }],
        routing: route ? [{ id: 'all', when: route, channels: ['team'] }] : []
    }
}

const checked = (change: Change, transfer = false) =>
    checkConfig(documentOf(change), { connections, guardrails: DEFAULT_GUARDRAILS, transfer })

/** What publishing says of the names in conditions. */
const found = (change: Change) => {
    const { errors, warnings } = checked(change)

    return [...errors, ...warnings].filter(({ code }) => /^(CFG-209|CFG-210|EXP-)/.test(code))
}
const findings = (change: Change) => found(change).map(({ severity, code }) => `${severity} ${code}`)
const messages = (change: Change) => found(change).map(({ message }) => message)

describe('a name nothing has', () => {
    it.each([
        ['release.fields.nope', 'CFG-210'],
        ['release.nope', 'EXP-112'],
        ['project.vars.nope', 'EXP-112'],
        ['inputs.nope', 'CFG-209']
    ])('stops `%s` in the visibleWhen of an input', (name, code) => {
        expect(findings({ asked: `${name} == "x"` })).toEqual([`error ${code}`])
    })

    it.each(['release.fields.nope', 'release.nope', 'project.vars.nope', 'action.nope'])(
        'stops `%s` in the visibleWhen of an action',
        (name) => {
            expect(found({ shown: `${name} == "x"` })).toMatchObject([{ severity: 'error' }])
            expect(messages({ shown: `${name} == "x"` })[0]).toContain(
                'always fails and the action can never be shown'
            )
        }
    )

    it.each(['release.nope', 'environment.nope', 'project.vars.nope', 'now.year'])(
        'stops `%s` in a rule',
        (name) => {
            expect(findings({ rule: `${name} == "x"` })).toEqual(['error EXP-112'])
        }
    )

    it.each(['event.nope', 'event.release.nope', 'event.release.fields.nope', 'project.nope'])(
        'stops `%s` in a route',
        (name) => {
            expect(found({ route: `${name} == "x"` })).toMatchObject([{ severity: 'error' }])
        }
    )

    it('is only a warning where another branch can succeed', () => {
        expect(findings({ shown: 'release.tag == "a" || release.nope == "x"' })).toEqual(['warning EXP-112'])
        expect(messages({ shown: 'release.tag == "a" || release.nope == "x"' })[0]).toContain('can fail')
    })

    it('is offered the name that was probably meant', () => {
        expect(messages({ shown: 'release.tga == "x"' })[0]).toContain('Did you mean `release.tag`?')
        expect(messages({ shown: 'release.fields.imag == "x"' })[0]).toContain(
            'Did you mean `release.fields.image`?'
        )
        expect(messages({ shown: 'project.vars.REGON == "x"' })[0]).toContain(
            'Did you mean `project.vars.REGION`?'
        )
    })

    it('does not repeat a name longer than any a project gives', () => {
        const name = 'x'.repeat(200)

        expect(messages({ shown: `release.${name} == 1` })[0]).not.toContain(name)
    })

    it('leaves `default.expr` alone, which nothing evaluates', () => {
        expect(findings({ start: 'release.nope' })).toEqual([])
    })

    it('only warns of it in a transfer', () => {
        const names = checked({ shown: 'release.nope == 1' }, true).errors.filter(
            ({ code }) => code === 'EXP-112'
        )

        expect(names).toEqual([])
        expect(checked({ shown: 'release.nope == 1' }, true).warnings).toContainEqual(
            expect.objectContaining({ code: 'EXP-112' })
        )
    })
})

describe('the names each condition has', () => {
    it.each([
        { rule: 'release.tag != "" && release.commit.branch == "main" && environment.name == "x"' },
        {
            rule: 'release.version.major > 1 && project.vars.REGION == "eu" && now > timestamp("2026-01-01T00:00:00Z")'
        },
        { shown: 'action.executorKind == "http.request" && release.fields.image != ""' },
        {
            asked: 'actor.email != "" && "admin" in actor.roles && inputs.ticket != null && inputs.api_key == null'
        },
        {
            asked: 'inputs.owner.email != "" && "a" in inputs.tags && inputs.tags[0] == "a" && size(actor.groups) == 0'
        },
        { route: 'event.type == "release.ready" && event.status == "ready" && project.slug == "web"' },
        // A release event holds what Grant does not record yet, as null or empty.
        { route: 'event.release.buildUrl == null && size(event.release.changes) == 0' },
        { route: 'event.release.deployments.staging.status == null && event.release.commit.message == null' },
        // And nothing of a run, whose names are therefore not judged.
        { route: 'event.run.nope == 1 || event.environment.nope == 1 || event.actor.nope == 1' }
    ])('are accepted: %o', (change) => {
        expect(found(change)).toEqual([])
    })

    it.each([
        ['has(release.fields.note) && release.fields.note == "x"'],
        ['!has(release.fields.note) || release.fields.note == "x"'],
        ['has(release.fields.note) ? release.fields.note == "x" : false'],
        ['"note" in release.fields && release.fields.note == "x"']
    ])('takes a guard at its word: %s', (shown) => {
        expect(found({ shown })).toEqual([])
    })

    it.each<[Change, string, string]>([
        [
            { shown: 'release.fields.note == "x"' },
            'is optional on release types `web`',
            'release.fields.note'
        ],
        [
            { shown: 'release.fields.image == "x"', statuses: ['ready', 'failed'] },
            'Only a `ready` release is sure to have the required field `image`',
            'release.fields.image'
        ],
        [
            { rule: 'release.fields.only_web == "x"', does: { warn: ['deploy', 'notify'] } },
            'is not defined on release types `api`',
            'release.fields.only_web'
        ],
        [
            { route: 'event.release.fields.image == "x"' },
            'Only a `ready` release',
            'event.release.fields.image'
        ],
        [{ asked: 'inputs.where.name == "x"' }, 'Input `where` may be left empty', 'inputs.where.name'],
        [
            { rule: 'environment.name == "x"', does: { warn: ['deploy', 'notify'] } },
            'Some actions of this rule have no environment',
            'environment.name'
        ]
    ])('warns of a name that may not be there, and says what to guard: %o', (change, what, name) => {
        const [finding, ...others] = found(change)

        expect(others).toEqual([])
        expect(finding).toMatchObject({ severity: 'warning' })
        expect(finding?.message).toContain(what)
        expect(finding?.message).toContain('can fail')
        expect(finding?.message).toContain(`Guard it with \`has(${name})\`.`)

        // The guard it names does quiet it.
        const guarded = Object.fromEntries(
            Object.entries(change).map(([key, value]) =>
                typeof value === 'string' ? [key, `has(${name}) && ${value}`] : [key, value]
            )
        )

        expect(found(guarded)).toEqual([])
    })

    // As templates count it: a `default` that can fill the field stands in, and a blank one cannot.
    it('counts a field as there when its default fills it', () => {
        expect(found({ shown: 'release.fields.filled == "x"' })).toEqual([])
        expect(findings({ shown: 'release.fields.blank == "x"' })).toEqual(['warning CFG-210'])
    })

    it('offers a name under `event.release` with the whole way to it', () => {
        expect(messages({ route: 'event.release.fields.imag == "x"' })[0]).toContain(
            'Did you mean `event.release.fields.image`?'
        )
    })

    it('offers nothing under an environment an action does not have', () => {
        expect(messages({ shown: 'environment.nmae == "x"', environments: [] })[0]).not.toContain(
            'Did you mean'
        )
    })

    it('judges a rule by the actions it names, narrowed by where it applies', () => {
        const rule = 'release.fields.only_web == "x" && environment.name == "x"'
        const both = { disable: ['deploy', 'notify'] }

        expect(findings({ rule, does: both })).toHaveLength(2)
        expect(findings({ rule, does: { disable: ['deploy'] } })).toEqual([])
        expect(findings({ rule, does: both, appliesTo: { releaseTypes: ['web'] } })).toEqual([])
        expect(findings({ rule, does: both, appliesTo: { environments: ['staging'] } })).toEqual([])
        // Nowhere it applies has an action it names, which CFG-712 says.
        expect(findings({ rule: 'release.nope == 1', appliesTo: { releaseTypes: ['api'] } })).toEqual([])
    })

    it('has no environment under an action that has none', () => {
        const change = { shown: 'environment.name == "x"', environments: [] }

        expect(findings(change)).toEqual(['error EXP-112'])
        expect(messages(change)[0]).toContain('The action `deploy` has no environment')
        expect(messages({ ...change, shown: 'has(environment.name)' })[0]).toContain('never true')
        expect(findings({ ...change, shown: 'environment == null' })).toEqual([])
    })

    it('says of a guard for a name nothing has that it is never true', () => {
        const change = { shown: 'has(release.nope) && release.nope == 1' }

        expect(findings(change)).toEqual(['warning EXP-112'])
        expect(messages(change)[0]).toContain('asking for it with `has()` or `in` is never true')
    })
})

describe('a fact Grant does not record yet', () => {
    it('is a warning in a rule, and says what the rule will do', () => {
        const change = {
            rule: 'release.deployments.staging.status != "succeeded"',
            does: { disable: ['deploy'], hide: ['notify'], requireApproval: ['deploy'], recommend: 'deploy' }
        }
        const [finding, ...others] = found(change)

        expect(others).toEqual([])
        expect(finding).toMatchObject({ severity: 'warning', code: 'EXP-112' })
        expect(finding?.message).toContain('Grant does not record `release.deployments` yet')
        expect(finding?.message).toContain('always fails')
        expect(finding?.message).toContain('for every release it applies to')
        expect(finding?.message).toContain('`deploy`, `notify` are disabled')
        expect(finding?.message).toContain('`deploy` needs approval')
        expect(finding?.message).toContain('`deploy` is not recommended')
    })

    it.each([
        'has(release.changes)',
        '"changes" in release',
        'pathsChanged("docs/**")',
        'release.commit.message == "x"'
    ])('warns of `%s` in a rule, whose every look fails', (rule) => {
        expect(findings({ rule, does: { warn: ['deploy'] } })).toEqual(['warning EXP-112'])
        expect(messages({ rule, does: { warn: ['deploy'] } })[0]).toContain(
            'always fails and the rule fails closed'
        )
        expect(messages({ rule, does: { warn: ['deploy'] } })[0]).toContain('`deploy` is warned about')
    })

    it('says can fail where another branch may settle the rule', () => {
        const [message] = messages({ rule: 'release.tag == "a" && size(release.changes) > 0' })

        expect(message).toContain('can fail')
        expect(message).not.toContain('always fails')
    })

    // The name is right in one and wrong in the other: only the wrong one is for the author to correct.
    it.each([
        ['size(release.changes) > release.nope', ['error EXP-112', 'warning EXP-112']],
        ['release.deployments.stagin.status == "x"', ['error EXP-112', 'warning EXP-112']],
        ['release.changes.size() == release.fields.nope', ['error CFG-210', 'warning EXP-112']]
    ])('still stops a misspelt name beside it: %s', (rule, expected) => {
        expect(findings({ rule }).sort()).toEqual(expected)
    })

    // With the changes recorded, one with none would answer false before the name is read.
    it('only warns of a misspelt name that a recorded fact could make `&&` pass over', () => {
        expect(findings({ rule: 'size(release.changes) > 0 && release.nope == 1' })).toEqual([
            'warning EXP-112',
            'warning EXP-112'
        ])
    })

    it.each(['has(release.changes)', 'release.changes.size() > 0', 'pathsChanged("docs/**")'])(
        'stops `%s` in the visibleWhen of an action, which could never be shown',
        (shown) => {
            expect(findings({ shown })).toEqual(['error EXP-112'])
        }
    )

    it('is left out, not refused, in the visibleWhen of an input', () => {
        expect(findings({ asked: 'release.changes.size() > 0' })).toEqual(['error EXP-112'])
        expect(findings({ asked: 'has(release.changes)' })).toEqual(['warning EXP-112'])
        expect(messages({ asked: 'has(release.changes)' })[0]).toContain('never true')
    })

    it('includes the identity provider groups of the actor', () => {
        expect(findings({ asked: 'actor.groups[0] == "a"' })).toEqual(['error EXP-112'])
        expect(findings({ asked: '"a" in actor.groups' })).toEqual(['warning EXP-112'])
        expect(messages({ asked: '"a" in actor.groups' })[0]).toContain('no identity provider groups')
    })
})
