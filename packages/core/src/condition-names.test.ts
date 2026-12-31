// SPDX-License-Identifier: Apache-2.0
// The names conditions read, judged as a draft is. That the values agree is checked in apps/server.

import { SCHEMA_VERSION, UNRECORDED_RELEASE_FACTS } from '@grantgate/config-model'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { factShapes } from './condition-names.ts'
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
    /** More fields of the release types `web` and `api`. */
    webFields?: Declared[]
    apiFields?: Declared[]
    /** Of the route, which another follows. */
    stop?: boolean
    fallback?: boolean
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
    statuses = ['ready'],
    webFields = [],
    apiFields = [],
    stop,
    fallback
}: Change) {
    return {
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web', ...(fallback && { defaultChannel: 'team' }) },
        variables: [{ key: 'REGION', value: 'eu' }],
        environments: [{ id: 'staging', name: 'Staging' }],
        releaseTypes: [
            releaseType('web', [
                ['image', true],
                ['note', false],
                ['meta', false, 'json'],
                ['only_web', true],
                ['filled', false, 'text', '{{ release.tag }}'],
                ['blank', false, 'text', ''],
                ...webFields
            ]),
            releaseType('api', [['image', true], ...apiFields])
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
        routing: route
            ? [
                  { id: 'all', when: route, channels: ['team'], stop },
                  ...(stop === undefined ? [] : [{ id: 'rest', when: 'true', channels: ['team'] }])
              ]
            : []
    }
}

const checked = (change: Change, transfer = false) => {
    const all = checkConfig(documentOf(change), { connections, guardrails: DEFAULT_GUARDRAILS, transfer })
    // Whatever a finding here is told beside its English, the English says too.
    expect([...all.errors, ...all.warnings].filter(({ words }) => words).flatMap(untold)).toEqual([])

    return all
}

/** What publishing says of the names in conditions. */
const found = (change: Change) => {
    const { errors, warnings } = checked(change)

    // EXP-120 is a warning of the types compared, which condition-types.test.ts is about.
    return [...errors, ...warnings.filter(({ code }) => code !== 'EXP-120')].filter(({ code }) =>
        /^(CFG-209|CFG-210|EXP-)/.test(code)
    )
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
        expect(messages({ shown: 'release.tag == "a" || release.nope == "x"' })[0]).toContain('may fail')
    })

    // Each side asks for what the other reads, under a `?:` that reads it: neither can vouch.
    it('says something of two guards that lean on each other', () => {
        const side = (x: string, y: string) => `(${x} == "p" ? has(${y}) : has(${y}))`
        const [a, b] = ['release.fields.note', 'release.fields.meta']

        expect(findings({ shown: `${side(a, b)} && ${side(b, a)}` })).toEqual([
            'warning CFG-210',
            'warning CFG-210'
        ])
    })

    // Looking into the changes, once they are recorded, shows a name that no release could have then.
    it('stops a name that a guard for it was said of too', () => {
        const rule =
            'has(release.nope) || (size(release.pullRequests) > 0 ? release.nope == 1 : release.nope == 2)'

        expect(findings({ rule })).toContain('error EXP-112')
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
        { route: 'event.release.buildUrl == null && size(event.release.changedPaths) == 0' },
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
        expect(finding?.message).toContain('may fail')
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

describe('`in` on what is no map and no list', () => {
    it.each<[Change, string, string]>([
        [{ shown: '"hotfix" in release.tag' }, 'EXP-112', 'release.tag.contains("hotfix")'],
        [
            { rule: '!("hotfix" in release.commit.branch)' },
            'EXP-112',
            'release.commit.branch != null && release.commit.branch.contains("hotfix")'
        ],
        [{ shown: '"x" in release.fields.image' }, 'CFG-210', 'release.fields.image.contains("x")'],
        [{ rule: '"x" in project.vars.REGION' }, 'EXP-112', 'project.vars.REGION.contains("x")'],
        [
            { asked: '"x" in inputs.ticket' },
            'CFG-209',
            'inputs.ticket != null && inputs.ticket.contains("x")'
        ],
        [{ route: '"release" in event.type' }, 'EXP-112', 'event.type.contains("release")'],
        [{ asked: '"x" in actor.email' }, 'EXP-112', 'actor.email != null && actor.email.contains("x")'],
        [{ asked: '"x" in actor.roles[0]' }, 'EXP-112', 'actor.roles[0].contains("x")'],
        [
            { shown: '"x" in project.timezone' },
            'EXP-112',
            'project.timezone != null && project.timezone.contains("x")'
        ]
    ])('is an error, and says what a text is looked in with: %o', (change, code, instead) => {
        const [finding, ...others] = found(change)

        expect(others).toEqual([])
        expect(finding).toMatchObject({ severity: 'error', code })
        expect(finding?.message).toContain('`in` looks in a map or a list')
        expect(finding?.message).toContain('always fails')
        expect(finding?.message).toContain(`\`${instead}\``)
        expect(found(Object.fromEntries(Object.keys(change).map((key) => [key, instead])))).toEqual([])
    })

    it('says so of a key that is worked out', () => {
        const change = { rule: 'release.tag in release.commit.sha' }

        expect(findings(change)).toEqual(['error EXP-112'])
        expect(messages(change)[0]).toContain(
            '`.contains()` on `release.commit.sha`, after `release.commit.sha != null`'
        )
    })

    it.each<[Change]>([
        [{ rule: '"1" in release.version.major' }],
        [{ rule: '1 in environment.order' }],
        [{ shown: '"x" in release.createdAt' }],
        [{ asked: '"x" in inputs.api_key' }],
        [{ shown: '"x" in release.fields.count', webFields: [['count', true, 'number']] }]
    ])('offers no `.contains` of what is no text: %o', (change) => {
        const [finding] = found(change)

        expect(finding).toMatchObject({ severity: 'error' })
        expect(finding?.message).toContain('Compare it with `==` instead.')
    })

    it('has nothing to offer of a fact a release event holds as null', () => {
        const [finding, ...others] = found({ route: '"x" in event.release.commit.message' })

        expect(others).toEqual([])
        expect(finding).toMatchObject({ severity: 'error' })
        expect(finding?.message).toContain('Remove it.')
    })

    it('is a warning where another branch may succeed', () => {
        const change = { shown: 'release.tag == "a" || "x" in release.tag' }

        expect(findings(change)).toEqual(['warning EXP-112'])
        expect(messages(change)[0]).toContain('may fail')
    })

    it('is a warning of a field that is JSON on some release types and text on others', () => {
        const change = {
            rule: '"a" in release.fields.meta',
            does: { warn: ['deploy', 'notify'] },
            apiFields: [['meta', true] as Declared]
        }

        expect(findings(change)).toEqual(['warning CFG-210', 'warning CFG-210'])
        expect(messages(change)[1]).toContain('does not always hold JSON on release types `api`')
    })

    it('leaves what JSON holds to the project', () => {
        expect(found({ shown: 'has(release.fields.meta) && "a" in release.fields.meta' })).toEqual([])
    })
})

describe('a JSON field that a `default` can fill, which is then text', () => {
    const defaulted = {
        apiFields: [['meta', false, 'json', '{{ release.tag }}'] as Declared],
        does: { warn: ['deploy', 'notify'] }
    }

    it('says why, and guards what is under it', () => {
        const [message] = messages({
            rule: 'has(release.fields.meta) && release.fields.meta.a == 1',
            ...defaulted
        })

        expect(message).toContain('on release types `api`')
        expect(message).toContain('a default is stored as text')
        expect(message).not.toContain('does not always hold JSON')
        expect(message).toContain('Guard it with `has(release.fields.meta.a)`.')
    })

    it('offers `has()` for `in`, which fails on text', () => {
        const [message] = messages({
            rule: 'has(release.fields.meta) && "a" in release.fields.meta',
            ...defaulted
        })

        expect(message).toContain('a default is stored as text')
        expect(message).toContain('use `has(release.fields.meta.a)`, which answers false on text')
        expect(mended({ rule: '"a" in release.fields.meta', ...defaulted })).toBe(
            'has(release.fields.meta) && has(release.fields.meta.a)'
        )
    })

    it('says to drop the `default` where nothing can guard the name', () => {
        const change = { rule: 'has(release.fields.meta) && "a-b" in release.fields.meta', ...defaulted }

        expect(messages(change)[0]).toContain('Make the field JSON, with no `default`')
    })
})

describe('a name that is there has a holder that is no null', () => {
    const some = { does: { warn: ['deploy', 'notify'] } }

    it.each(['has(environment.name) && environment.frozen', '!has(environment.name) || environment.frozen'])(
        'vouches for the rest of them: %s',
        (rule) => {
            expect(found({ rule, ...some })).toEqual([])
        }
    )

    it('says only of an `in` that it may fail, and not of what it vouches for', () => {
        const rule = '"name" in environment ? environment.frozen : false'
        const [message, ...others] = messages({ rule, ...some })

        expect(others).toEqual([])
        expect(message).toContain('Use `has(environment.name)`')
    })
})

describe('what a finding says of where the condition is read', () => {
    it('counts a number field only among the release types there', () => {
        const count = {
            webFields: [['count', true] as Declared],
            apiFields: [['count', true, 'number'] as Declared]
        }

        expect(messages({ shown: '"x" in release.fields.count', ...count })[0]).toContain(
            'release.fields.count.contains("x")'
        )
    })

    it('names only the actions the rule applies to', () => {
        const [message] = messages({
            rule: 'release.nope == 1',
            does: { disable: ['deploy', 'notify'] },
            appliesTo: { environments: ['staging'] }
        })

        expect(message).toContain('`deploy` is disabled')
        expect(message).not.toContain('notify')
    })
})

describe('a position in a list', () => {
    it.each(['event.release.changedPaths[0] == "x"', 'event.release.pullRequests[0].title == "x"'])(
        'is an error where a release event always has the list empty: %s',
        (route) => {
            expect(findings({ route })).toEqual(['error EXP-112'])
            expect(messages({ route })[0]).toContain('A release event always has an empty')
        }
    )

    it('is not judged in any other list', () => {
        expect(found({ asked: 'actor.roles[9] == "a" || inputs.tags[9] == "a"' })).toEqual([])
    })
})

/** The condition after doing what its first finding says, until nothing is found. */
function mended(change: Change) {
    const key = (['shown', 'asked', 'rule', 'route'] as const).find((each) => change[each]) as 'shown'
    let source = change[key] as string

    for (let round = 0; round < 4; round++) {
        const [finding] = found({ ...change, [key]: source })

        if (!finding) return source

        const [, how, said] = /(Guard it with|Use|Check|use) `([^`]+)`/.exec(finding.message) ?? []

        if (!said) throw new Error(finding.message)
        // A guard goes before the condition, and what is used instead replaces it.
        if (how === 'Guard it with') source = `${said} && ${source}`
        else if (how === 'Check') source = `${said} && ${source}`
        else source = said
    }

    return `still found: ${source}`
}

describe('the guard a message says', () => {
    const meta = { apiFields: [['meta', true] as Declared], does: { warn: ['deploy', 'notify'] } }
    const some = { does: { warn: ['deploy', 'notify'] } }

    it.each<[Change, string]>([
        [
            { rule: 'release.fields.meta.a == "x"', ...meta },
            'has(release.fields.meta.a) && has(release.fields.meta) && release.fields.meta.a == "x"'
        ],
        [
            { shown: 'release.fields["in"] == "x"', webFields: [['in', false]] },
            '"in" in release.fields && release.fields["in"] == "x"'
        ],
        [
            { rule: 'release.tag in environment', ...some },
            'environment != null && release.tag in environment'
        ],
        [{ rule: '"name" in environment', ...some }, 'has(environment.name)'],
        [{ asked: 'release.tag in inputs.where' }, 'inputs.where != null && release.tag in inputs.where'],
        [{ route: '"x" in event.environment' }, 'has(event.environment.x)'],
        [{ asked: '1 in inputs.where' }, 'inputs.where != null && 1 in inputs.where']
    ])('compiles and settles the finding: %o', (change, expected) => {
        expect(mended(change)).toBe(expected)
    })

    it.each(['release.fields.meta["a-b"] == 1', 'release.fields.meta[0] == 1'])(
        'says there is none where `has()` cannot ask: %s',
        (rule) => {
            // The field itself is guarded first; what is under it then has nothing to guard it with.
            const [message] = messages({ rule: `has(release.fields.meta) && ${rule}`, ...meta })

            expect(message).toContain('Make the field JSON on every release type that has it.')
            expect(message).not.toContain('has(')
        }
    )
})

describe('a comparison with null', () => {
    const some = { does: { warn: ['deploy', 'notify'] } }

    it.each<[Change]>([
        [{ rule: 'environment != null && environment.name == "x"', ...some }],
        [{ rule: 'environment == null || environment.name == "x"', ...some }],
        [{ rule: 'environment != null && "name" in environment', ...some }],
        [{ asked: 'inputs.where != null && inputs.where.name == "x"' }],
        [{ asked: 'inputs.where == null ? false : "name" in inputs.where' }],
        [{ route: 'event.environment != null && "id" in event.environment' }]
    ])('vouches for the names under what may only hold null: %o', (change) => {
        expect(found(change)).toEqual([])
    })

    // Reading a key that is not there fails, so it vouches for no field.
    it('does not vouch for a release field', () => {
        const change = { shown: 'release.fields.note != null && release.fields.note == "x"' }

        expect(findings(change)).toEqual(['warning CFG-210', 'warning CFG-210'].slice(1))
    })

    it('is not narrowed by a type or a status, and so only says may', () => {
        const change = {
            rule: 'release.type == "web" && release.fields.only_web == "y"',
            ...some
        }

        expect(messages(change)[0]).toContain('may fail')
    })
})

describe('a route that fails', () => {
    const route = 'event.release.fields.note == "x"'
    const said = (change: Change) => messages({ route, ...change })[0]

    it('sends nowhere', () => {
        expect(said({})).toContain('may fail, and then the route sends nowhere.')
    })

    it('keeps the default channel from being used, and a `stop` route those after it', () => {
        expect(said({ fallback: true })).toContain(
            'the route sends nowhere, and the default channel is not used for that event.'
        )
        expect(said({ stop: true })).toContain(
            'the route sends nowhere, and the routes after it are not used for that event.'
        )
        expect(said({ fallback: true, stop: true })).toContain(
            'the route sends nowhere, and the default channel and the routes after it are not used'
        )
        expect(said({ fallback: true, route: 'event.release.nope == 1' })).toContain(
            'the route never sends anything, and the default channel is not used for any event.'
        )
    })

    it('holds back as much where the route rules out the null before it reads', () => {
        const guarded =
            '(event.environment == null || event.environment.id == "x") && event.release.nope == 1'

        expect(said({ route: guarded, fallback: true })).toContain('the default channel is not used')
    })

    // routeEvent passes such a route over, as one about another kind of event.
    it.each([
        'event.environment.id == "x"',
        'event.environment["id"] == "x"',
        'event["action"].id == "x"',
        '"id" in event.action'
    ])('holds back nothing where a part a release event lacks keeps it from matching: %s', (read) => {
        const route = `${read} && event.release.fields.note == "x"`

        expect(said({ route, fallback: true, stop: true })).toContain('the route sends nowhere.')
    })

    it('holds back where the route can match by something else', () => {
        const route = 'event.environment.id == "x" || event.release.fields.note == "x"'

        expect(said({ route, fallback: true })).toContain('the default channel is not used for that event.')
    })

    it('says nothing of a list position in a condition that can succeed without it', () => {
        const guarded = 'size(event.release.changedPaths) > 0 && event.release.changedPaths[0] == "x"'

        expect(found({ route: guarded })).toEqual([])
    })

    it('does not take what else is absent to make a guarded list position fail', () => {
        const chosen =
            'size(event.release.changedPaths) > 0 ? event.release.changedPaths[0] == "x" : project.vars.NOPE == "x"'

        expect(messages({ route: chosen })).toEqual([expect.stringContaining('NOPE')])
    })

    // Neither says anything of how long the list is.
    it.each([
        'event.release.changes != null && event.release.changes[0].sha == "x"',
        'has(event.release.changes) && event.release.changes[0].sha == "x"'
    ])('does not take that for a guard of the position: %s', (route) => {
        expect(found({ route })).toEqual([expect.objectContaining({ code: 'EXP-112' })])
    })

    it.each([
        'event.release.status == "ready" && "a" in event.release.commit.message',
        '"a" in event.release.commit.message'
    ])('holds back nothing for what Grant does not record: %s', (route) => {
        const said = messages({ route, fallback: true, stop: true }).join()

        expect(said).not.toContain('not used')
        expect(said).toContain('route')
    })

    it('warns of a list position where nothing looks at the list, though the condition can succeed', () => {
        const route = 'event.release.tag == "v1" && event.release.changes[0].sha == "x"'

        expect(found({ route })).toEqual([expect.objectContaining({ severity: 'warning', code: 'EXP-112' })])
    })

    it('takes a false `in` to show that what was looked in is no null', () => {
        const rule = '"name" in environment ? true : environment.frozen'

        expect(messages({ rule, does: { warn: ['deploy', 'notify'] } })).toHaveLength(1)
    })
})

// `has()` answers false under a null; `in` fails on it.
describe('`in` on what may hold null', () => {
    it.each<[Change, string]>([
        [{ rule: '"id" in environment', does: { warn: ['deploy', 'notify'] } }, 'environment.id'],
        [{ asked: '"name" in inputs.where' }, 'inputs.where.name'],
        [{ route: '"id" in event.environment' }, 'event.environment.id']
    ])('is a warning that says to use `has()`: %o', (change, name) => {
        const [finding, ...others] = found(change)

        expect(others).toEqual([])
        expect(finding).toMatchObject({ severity: 'warning' })
        expect(finding?.message).toContain('may fail')
        expect(finding?.message).toContain(`Use \`has(${name})\`, which answers false there.`)
    })

    it('is an error where it is always null', () => {
        expect(findings({ shown: '"id" in environment', environments: [] })).toEqual(['error EXP-112'])
    })

    it('says nothing of a map that is always there', () => {
        expect(found({ shown: '"image" in release.fields && "id" in environment' })).toEqual([])
    })
})

describe('the authors of a release', () => {
    it('are a fact Grant records, to a rule and to a route', () => {
        const shared =
            'release.authors != null && release.authors.exists(a, a.commits > 2 && a.name == "Ann")'

        expect(found({ rule: shared })).toEqual([])
        expect(found({ shown: 'release.authors != null && size(release.authors) > 1' })).toEqual([])
        expect(found({ route: 'event.release.authors.exists(a, a.login == "ann")' })).toEqual([])
    })

    it('carry no email, and a login that may be null', () => {
        const first = 'release.authors != null && release.authors[0]'
        // The name is wrong, and the list it is read through may be null.
        const both = ['error EXP-112', 'warning EXP-121']
        expect(findings({ rule: 'release.authors[0].email == "x"' })).toEqual(both)
        expect(findings({ rule: 'release.authors[0].login.startsWith("a")' })).toEqual(['warning EXP-121'])
        expect(findings({ rule: `${first}.name.startsWith("a")` })).toEqual([])
    })
})

describe('the changes and build link of a release', () => {
    it('are facts Grant records, to a rule', () => {
        const rule =
            'release.changes == null || release.changesTruncated || release.changes.exists(c, "WEB-1" in c.issues)'

        expect(found({ rule })).toEqual([])
        const first = 'release.changes != null && release.changes[0].message.startsWith("feat")'
        expect(found({ rule: first })).toEqual([])
        expect(found({ route: 'event.release.buildUrl != null' })).toEqual([])
    })

    it('hold a build link, author and pull request that may be null', () => {
        expect(findings({ rule: 'release.buildUrl.startsWith("https://")' })).toEqual(['warning EXP-121'])
        expect(findings({ rule: 'release.changes[0].author.startsWith("a")' })).toEqual(['warning EXP-121'])
        expect(findings({ rule: 'release.changes[0].email == "x"' })).toEqual([
            'error EXP-112',
            'warning EXP-121'
        ])
    })

    it('are not carried by a release event, which a route is told', () => {
        const route = 'event.release.changes[0].sha == "x"'

        expect(findings({ route })).toEqual(['error EXP-112'])
        expect(messages({ route })[0]).toContain('carries no change list')
    })

    it.each([
        'size(event.release.changes) > 0',
        'event.release.changes.exists(c, c.pr == 1)',
        'has(event.release.changes)',
        'event.release.changesTruncated',
        'event["release"].changes == []'
    ])('are said to a route that reads %s', (route) => {
        expect(findings({ route })).toEqual(['warning EXP-112'])
        expect(messages({ route })[0]).toContain('An event carries no change list')
    })
})

describe('where a release is deployed', () => {
    it.each([
        'release.deployments.staging.status != "succeeded"',
        '"staging" in release.succeededEnvironments',
        'release.succeededEnvironments[0] == "staging"',
        'release.deployments.staging.runNumber != null'
    ])('is judged like any other fact of a release: %s', (rule) => {
        expect(found({ rule, does: { disable: ['deploy'] } })).toEqual([])
    })

    it.each([
        'release.deployments.stagin.status == "x"',
        'release.deployments.staging.nope == "x"',
        'event.release.deployments.stagin.status == null'
    ])('has only the environments of the project, with what each holds: %s', (source) => {
        const change = source.startsWith('event') ? { route: source } : { rule: source }

        expect(findings(change)).toEqual(['error EXP-112'])
    })
})

describe('a fact Grant does not record yet', () => {
    it('has a shape for a release event under each, and no other', () => {
        expect(Object.keys(factShapes).sort()).toEqual([...UNRECORDED_RELEASE_FACTS].sort())
    })

    it('is a warning in a rule, and says what the rule will do', () => {
        const change = {
            rule: 'size(release.changedPaths) == 0',
            does: { disable: ['deploy'], hide: ['notify'], requireApproval: ['deploy'], recommend: 'deploy' }
        }
        const [finding, ...others] = found(change)

        expect(others).toEqual([])
        expect(finding).toMatchObject({ severity: 'warning', code: 'EXP-112' })
        expect(finding?.message).toContain('Grant does not record `release.changedPaths` yet')
        expect(finding?.message).toContain('always fails')
        expect(finding?.message).toContain('for every release it applies to')
        expect(finding?.message).toContain('`deploy`, `notify` are disabled')
        expect(finding?.message).toContain('`deploy` needs approval')
        expect(finding?.message).toContain('`deploy` is not recommended')
    })

    it.each([
        'has(release.pullRequests)',
        '"pullRequests" in release',
        'pathsChanged("docs/**")',
        'release.commit.message == "x"'
    ])('warns of `%s` in a rule, whose every look fails', (rule) => {
        expect(findings({ rule, does: { warn: ['deploy'] } })).toEqual(['warning EXP-112'])
        expect(messages({ rule, does: { warn: ['deploy'] } })[0]).toContain(
            'always fails and the rule fails closed'
        )
        expect(messages({ rule, does: { warn: ['deploy'] } })[0]).toContain('`deploy` is warned about')
    })

    it('says may fail where another branch may settle the rule', () => {
        const [message] = messages({ rule: 'release.tag == "a" && size(release.pullRequests) > 0' })

        expect(message).toContain('may fail')
        expect(message).not.toContain('always fails')
    })

    // The name is right in one and wrong in the other: only the wrong one is for the author to correct.
    it.each([
        ['size(release.pullRequests) > release.nope', ['error EXP-112', 'warning EXP-112']],
        ['release.pullRequests.size() == release.fields.nope', ['error CFG-210', 'warning EXP-112']]
    ])('still stops a misspelt name beside it: %s', (rule, expected) => {
        expect(findings({ rule }).sort()).toEqual(expected)
    })

    // With the changes recorded, one with none would answer false before the name is read.
    it('only warns of a misspelt name that a recorded fact could make `&&` pass over', () => {
        expect(findings({ rule: 'size(release.pullRequests) > 0 && release.nope == 1' })).toEqual([
            'warning EXP-112',
            'warning EXP-112'
        ])
    })

    it.each(['has(release.pullRequests)', 'release.pullRequests.size() > 0', 'pathsChanged("docs/**")'])(
        'stops `%s` in the visibleWhen of an action, which could never be shown',
        (shown) => {
            expect(findings({ shown })).toEqual(['error EXP-112'])
        }
    )

    it('is left out, not refused, in the visibleWhen of an input', () => {
        expect(findings({ asked: 'release.pullRequests.size() > 0' })).toEqual(['error EXP-112'])
        expect(findings({ asked: 'has(release.pullRequests)' })).toEqual(['warning EXP-112'])
        expect(messages({ asked: 'has(release.pullRequests)' })[0]).toContain('never true')
    })

    it('includes the identity provider groups of the actor', () => {
        expect(findings({ asked: 'actor.groups[0] == "a"' })).toEqual(['error EXP-112'])
        expect(findings({ asked: '"a" in actor.groups' })).toEqual(['warning EXP-112'])
        expect(messages({ asked: '"a" in actor.groups' })[0]).toContain('no identity provider groups')
    })
})
