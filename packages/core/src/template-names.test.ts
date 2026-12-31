// SPDX-License-Identifier: Apache-2.0
// The names templates read, judged as a draft is. That a run agrees is checked in apps/server.

import { parseConfig, RUN_NAMES, type RunName, SCHEMA_VERSION } from '@grantgate/config-model'
import { parseTemplate, type TemplateAst } from '@grantgate/expression'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { checkConfig, DEFAULT_GUARDRAILS } from './config-check.ts'
import { runNameCheck } from './template-names.ts'

const GITHUB = '0193f2c4-0000-7000-8000-00000000c0de'
const HTTP = '0193f2c4-0000-7000-8000-0000000000aa'
const MANUAL = '0193f2c4-0000-7000-8000-0000000000bb'
const connections = new Map([
    [GITHUB, { kind: 'github', capabilities: ['executor'], executorKinds: ['github.workflow_dispatch'] }],
    [HTTP, { kind: 'http', capabilities: ['executor'], executorKinds: ['http.request'] }],
    [MANUAL, { kind: 'manual', capabilities: ['executor'], executorKinds: ['manual.checklist'] }]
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
    { key: 'regions', label: 'Regions', type: 'multiselect', options, required: true },
    { key: 'tags', label: 'Tags', type: 'multiselect', options },
    {
        key: 'zones',
        label: 'Zones',
        type: 'multiselect',
        options,
        required: true,
        visibleWhen: "release.tag != ''"
    },
    { key: 'where', label: 'Where', type: 'environment', required: true },
    { key: 'api_key', label: 'Key', type: 'secret' }
]

interface Change {
    mapping?: Record<string, unknown>
    executor?: Record<string, unknown>
    environments?: string[]
    releaseTypes?: string[]
    statuses?: string[]
    /** More fields of the types `web` and `api`. */
    web?: Declared[]
    api?: Declared[]
    cli?: Declared[]
}

function documentOf({
    mapping = {},
    executor,
    environments = ['staging'],
    releaseTypes = ['web'],
    statuses = ['ready'],
    web = [],
    api = [],
    cli = []
}: Change = {}) {
    return {
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web' },
        variables: [{ key: 'REGION', value: 'eu' }],
        environments: [{ id: 'staging', name: 'Staging' }],
        releaseTypes: [
            releaseType('web', [
                ['image', true],
                ['note', false],
                ['meta', true, 'json'],
                ['only_web', true],
                ...web
            ]),
            releaseType('api', [['image', true], ...api]),
            releaseType('cli', [['image', false], ...cli])
        ],
        actions: [
            {
                id: 'deploy',
                label: 'Deploy',
                availability: { releaseTypes, environments, releaseStatuses: statuses },
                inputs,
                executor: executor ?? {
                    connection: HTTP,
                    kind: 'http.request',
                    config: { path: '/deploy' }
                },
                mapping
            }
        ]
    }
}

/** The action declares inputs of every type, to read their names: that some can't be run yet is not judged. */
const checked = (change: Change, transfer = false) => {
    const found = checkConfig(documentOf(change), { connections, guardrails: DEFAULT_GUARDRAILS, transfer })
    const judged = ({ code }: { code: string }) => code !== 'CFG-506'
    // Whatever a finding here is told beside its English, the English says too.
    expect([...found.errors, ...found.warnings].filter(({ words }) => words).flatMap(untold)).toEqual([])

    return { ...found, errors: found.errors.filter(judged), warnings: found.warnings.filter(judged) }
}

/** What publishing says of names, as `severity CODE path`. */
const findings = (change: Change) => {
    const { errors, warnings } = checked(change)

    return [...errors, ...warnings]
        .filter(({ code }) => /^(TPL|CFG-209|CFG-210)/.test(code))
        .map(({ severity, code, path }) => `${severity} ${code} ${path.replace('actions[deploy].', '')}`)
}

const mapped = (source: string, change: Change = {}) => findings({ ...change, mapping: { value: source } })
const said = (source: string, change: Change = {}) => {
    const { errors, warnings } = checked({ ...change, mapping: { value: source } })

    return [...errors, ...warnings].find(({ path }) => path === 'actions[deploy].mapping.value')?.message
}

const fallback = (source: string) => source.replace(' }}', " | default('x') }}")

describe('the names a run’s template reads', () => {
    it.each([
        '{{ release.tag }} {{ release.version.minor }} {{ release.commit.sha }} {{ release.url }}',
        '{{ release.fields }} {{ release.fields.image }} {{ release.fields.meta.any.depth }}',
        '{{ release.deployments.staging.status }} {{ release.deployments.staging.runNumber }}',
        '{{ release.deployments.staging.finishedAt }} {{ release.succeededEnvironments | join }}',
        '{{ project.vars }} {{ project.vars.REGION }} {{ project.timezone }}',
        '{{ environment }} {{ environment.lockReason }} {{ action.executorKind }}',
        '{{ actor.email }} {{ actor.roles[0] }} {{ actor.groups | join }}',
        '{{ run.reason }} {{ run.approvedBy[0].name }} {{ now }}',
        '{{ inputs }} {{ inputs.ticket }} {{ inputs.regions[2] }} {{ inputs.where.name }}'
    ])('are accepted: %s', (source) => {
        expect(mapped(source)).toEqual([])
    })

    it.each([
        '{{ release.tagg }}',
        '{{ release.tag.length }}',
        '{{ release.version.minor.x }}',
        '{{ release.fields[0] }}',
        '{{ release.deployments.stagin.status }}',
        '{{ release.deployments.staging.nope }}',
        '{{ release.fields.image.x }}',
        '{{ project.vars.REGON }}',
        '{{ project.vars.REGION.x }}',
        '{{ environment.url }}',
        '{{ actor.roles.first }}',
        '{{ run.approvedBy.email }}',
        '{{ now.year }}',
        '{{ inputs[0] }}',
        '{{ inputs.ticket.x }}',
        '{{ inputs.where.url }}'
    ])('refuses %s, and only warns once a default stands in', (source) => {
        expect(mapped(source)).toEqual(['error TPL-110 mapping.value'])
        expect(mapped(fallback(source))).toEqual(['warning TPL-110 mapping.value'])
    })

    it.each([
        'release.changedPaths',
        'release.pullRequests',
        'release.commit.message',
        'actor.groups[0]',
        'run.startedAt',
        'run.externalUrl'
    ])('refuses %s, never known when a run is sent, and says so', (name) => {
        expect(mapped(`{{ ${name} }}`)).toEqual(['error TPL-110 mapping.value'])
        expect(mapped(`{{ ${name} | default('x') }}`)).toEqual([])
        expect(said(`{{ ${name} }}`)).toContain('never known when')
        expect(said(`{{ ${name} }}`)).not.toContain('There is no')
    })

    it('keeps a namespace the context does not allow an error, default or not', () => {
        for (const source of ['{{ event.type }}', "{{ event.type | default('x') }}"]) {
            expect(mapped(source)).toEqual(['error TPL-110 mapping.value'])
        }
    })

    it('takes nothing of an environment for an action that has none', () => {
        expect(mapped('{{ environment.id }}', { environments: [] })).toEqual(['error TPL-110 mapping.value'])
        expect(said('{{ environment.id }}', { environments: [] })).toContain('has no environment')
        expect(mapped("{{ environment.id | default('x') }}", { environments: [] })).toEqual([])
        expect(mapped('{{ environment }}', { environments: [] })).toEqual([])
    })

    it('takes an input the action declares, and never a secret one', () => {
        expect(mapped('{{ inputs.typo }}')).toEqual(['error CFG-209 mapping.value'])
        expect(mapped("{{ inputs.typo | default('x') }}")).toEqual(['warning CFG-209 mapping.value'])
        expect(mapped('{{ inputs.api_key }}')).toEqual(['error TPL-120 mapping.value'])
        expect(mapped("{{ inputs.api_key | default('x') }}")).toEqual(['warning TPL-120 mapping.value'])
    })

    it('refuses a release field that no release type of the action has', () => {
        expect(mapped('{{ release.fields.tikcet }}')).toEqual(['error CFG-210 mapping.value'])
        expect(mapped("{{ release.fields.tikcet | default('x') }}")).toEqual([
            'warning CFG-210 mapping.value'
        ])
        // Another action's type has it, which is no help to this one.
        expect(mapped('{{ release.fields.only_web }}', { releaseTypes: ['api'] })).toEqual([
            'error CFG-210 mapping.value'
        ])
    })

    it('warns of a field some types of the action lack, naming them', () => {
        const change = { releaseTypes: ['web', 'api', 'cli'] }

        expect(mapped('{{ release.fields.only_web }}', change)).toEqual(['warning CFG-210 mapping.value'])
        expect(said('{{ release.fields.only_web }}', change)).toContain('release types `api`, `cli`')
        expect(mapped("{{ release.fields.only_web | default('') }}", change)).toEqual([])
        expect(mapped('{{ release.fields.image }}', { releaseTypes: ['web', 'api'] })).toEqual([])
    })

    it('warns of a field a release may be without', () => {
        expect(mapped('{{ release.fields.note }}')).toEqual(['warning TPL-111 mapping.value'])
        expect(mapped('{{ release.fields.image }}', { releaseTypes: ['cli'] })).toEqual([
            'warning TPL-111 mapping.value'
        ])
        expect(mapped("{{ release.fields.note | default('') }}")).toEqual([])
    })

    // Announce applies a default whatever the release's status (release-type.ts, `resolveFields`).
    it.each([
        ['text', 'stable'],
        ['number', '3'],
        ['url', 'https://acme.test'],
        ['text', 'v{{ release.commit.sha }}'],
        ['url', 'https://acme.test/{{ release.ref }}'],
        ['text', '{{ release.tag }}'],
        ['text', "{{ release.commit.sha | default('none') }}"]
    ])('takes a %s field with the default %j as one every release has', (type, filled) => {
        const web: Declared[] = [['filled', false, type, filled]]

        expect(mapped('{{ release.fields.filled }}', { web })).toEqual([])
        expect(
            mapped('{{ release.fields.filled }}', {
                web: [['filled', true, type, filled]],
                statuses: ['ready', 'building']
            })
        ).toEqual([])
    })

    it.each([
        ['text', ''],
        ['text', '  '],
        // Each may come out blank, fail to render, or not be what the field takes.
        ['text', '{{ release.commit.sha }}'],
        ['text', "{{ release.ref | default(' ') }}"],
        ['text', 'v{{ release.tag | date }}'],
        ['number', 'three'],
        ['url', 'not a link']
    ])('still warns of a %s field whose default %j may leave it out', (type, filled) => {
        expect(mapped('{{ release.fields.filled }}', { web: [['filled', false, type, filled]] })).toEqual([
            'warning TPL-111 mapping.value'
        ])
    })

    it('warns of a path under a field that some types do not hold as JSON, naming them', () => {
        const change: Change = { releaseTypes: ['web', 'api'], api: [['meta', true]] }

        expect(mapped('{{ release.fields.meta.sha }}', change)).toEqual(['warning TPL-111 mapping.value'])
        expect(said('{{ release.fields.meta.sha }}', change)).toContain('release types `api`')
        expect(mapped('{{ release.fields.meta }}', change)).toEqual([])
        expect(mapped("{{ release.fields.meta.sha | default('') }}", change)).toEqual([])
    })

    it('says both where one type takes text and the default of another fills it', () => {
        const change: Change = {
            releaseTypes: ['web', 'api', 'cli'],
            api: [['meta', true]],
            cli: [['meta', true, 'json', '{}']]
        }

        expect(said('{{ release.fields.meta.sha }}', change)).toContain(
            'does not always hold JSON on release types `api`, and holds text where its `default` fills it on release types `cli`'
        )
    })

    it('warns of a path under a JSON field with a default, which is text', () => {
        const why = said('{{ release.fields.filled.sha }}', { web: [['filled', true, 'json', '{}']] })

        expect(why).toContain('a default is stored as text')
        expect(why).not.toContain('does not always hold JSON')

        for (const required of [true, false]) {
            const web: Declared[] = [['filled', required, 'json', '{}']]

            expect(mapped('{{ release.fields.filled }}', { web })).toEqual([])
            expect(mapped('{{ release.fields.filled.sha }}', { web })).toEqual([
                'warning TPL-111 mapping.value'
            ])
            expect(mapped("{{ release.fields.filled.sha | default('') }}", { web })).toEqual([])
        }
    })

    it.each(['building', 'failed', 'superseded', 'withdrawn'])(
        'warns of a required field where the action also runs on a %s release',
        (status) => {
            const change = { statuses: ['ready', status] }

            expect(mapped('{{ release.fields.image }}', change)).toEqual(['warning TPL-111 mapping.value'])
            expect(said('{{ release.fields.image }}', change)).toContain(`\`${status}\``)
            expect(mapped("{{ release.fields.image | default('') }}", change)).toEqual([])
            expect(mapped('{{ release.tag }}', change)).toEqual([])
        }
    )

    it('warns of a path under an input that a run may leave empty', () => {
        for (const source of ['{{ inputs.tags[0] }}', '{{ inputs.zones[0] }}']) {
            expect(mapped(source)).toEqual(['warning TPL-111 mapping.value'])
            expect(mapped(source.replace(' }}', " | default('') }}"))).toEqual([])
        }
        // The input itself renders as empty.
        expect(mapped('{{ inputs.tags }} {{ inputs.zones }} {{ inputs.ticket }}')).toEqual([])
        expect(mapped('{{ inputs.tags.name }}')).toEqual(['error TPL-110 mapping.value'])
    })

    it('says nothing of fields when the action lists no release type there is', () => {
        const { errors, warnings } = checked({
            releaseTypes: ['gone'],
            mapping: { value: '{{ release.fields.image }} {{ release.fields.tikcet }}' }
        })

        expect(errors.map(({ code }) => code)).toEqual(['CFG-204'])
        expect(warnings.map(({ code }) => code)).not.toContain('CFG-210')
    })

    it('judges the settings as the mapping, and says a name once however often it is read', () => {
        expect(
            findings({
                executor: {
                    connection: GITHUB,
                    kind: 'github.workflow_dispatch',
                    config: { workflow: 'deploy.yml', ref: '{{ release.nope }} {{ release.nope }}' }
                }
            })
        ).toEqual(['error TPL-110 executor.config.ref'])
    })

    it('judges of a checklist only the words a run renders', () => {
        const checklist = (config: Record<string, unknown>) =>
            findings({ executor: { connection: MANUAL, kind: 'manual.checklist', config } })

        expect(
            checklist({
                instructions: '{{ release.nope }}',
                items: [{ id: '{{ release.nope }}', text: '{{ inputs.typo }}' }]
            })
        ).toEqual([
            'error TPL-110 executor.config.instructions',
            'error CFG-209 executor.config.items[{{ release.nope }}].text'
        ])
    })

    it('refuses an item that no run could give any words', () => {
        const item = (text: string, environments?: string[]) =>
            findings({
                ...(environments && { environments }),
                executor: {
                    connection: MANUAL,
                    kind: 'manual.checklist',
                    config: { items: [{ id: 'a', text }] }
                }
            }).filter((found) => found.startsWith('error'))

        expect(item("{{ run.externalUrl | default('') }} {{ release.changedPaths | default(' ') }}")).toEqual(
            ['error TPL-111 executor.config.items[a].text']
        )
        expect(item("Open {{ run.externalUrl | default('') }}")).toEqual([])
        expect(item("{{ run.externalUrl | default('the run') }}")).toEqual([])
        expect(item("{{ inputs.ticket | default('') }}")).toEqual([])
    })

    it('renders an item on the values no run has, to see what its filters make of them', () => {
        const item = (text: string, environments?: string[]) =>
            findings({
                ...(environments && { environments }),
                executor: {
                    connection: MANUAL,
                    kind: 'manual.checklist',
                    config: { items: [{ id: 'a', text }] }
                }
            })
        const blank = ['error TPL-111 executor.config.items[a].text']

        expect(item("{{ run.externalUrl | default('') | trim }}")).toEqual(blank)
        expect(item('{{ actor.groups | join }}')).toEqual(blank)
        expect(item('{{ environment }}', [])).toEqual(blank)
        // It has words: an environment as it is, and an empty list written out.
        expect(item('{{ environment }}')).toEqual([])
        expect(item('{{ actor.groups }}')).toEqual([])
        // A name that is refused already is not said a second time.
        expect(item('{{ release.nope }}')).toEqual(['error TPL-110 executor.config.items[a].text'])
    })

    it('judges no mapping a run does not render', () => {
        const { errors } = checked({
            executor: { connection: MANUAL, kind: 'manual.checklist', config: { items: [] } },
            mapping: { value: '{{ release.nope }}' }
        })

        expect(errors.map(({ code }) => code)).not.toContain('TPL-110')
    })

    it('only warns of them when a document is moved, so that the new draft can put them right', () => {
        const { errors, warnings } = checked({ mapping: { value: '{{ inputs.typo }}' } }, true)

        expect(errors).toEqual([])
        expect(warnings.map(({ code }) => code)).toContain('CFG-209')
    })

    // Counted, not timed: a search through the variables or the fields for each template would be quadratic.
    it('reads the project’s names once, however many templates there are', () => {
        const { config } = parseConfig(documentOf())
        const action = config?.actions[0]

        if (!config || !action) throw new Error('The test document does not parse')

        let reads = 0
        const counted = <T extends object>(list: T) =>
            new Proxy(list, {
                get(target, key, receiver) {
                    reads += 1
                    return Reflect.get(target, key, receiver)
                }
            })

        config.variables = counted(config.variables)
        config.releaseTypes = counted(config.releaseTypes)
        action.inputs = counted(action.inputs)

        const check = runNameCheck(config)
        const ast = parseTemplate('{{ project.vars.NOPE }} {{ inputs.nope }} {{ release.fields.nope }}')
            .ast as TemplateAst

        check(action, ast)
        const once = reads

        for (let time = 0; time < 1000; time++) check(action, ast)

        expect(reads).toBe(once)
    })
})

describe('the nearest name there is', () => {
    it.each([
        ['{{ release.tga }}', '`release.tag`'],
        ['{{ release.Tag }}', '`release.tag`'],
        ['{{ release.version.majr }}', '`release.version.major`'],
        ['{{ release.verison.major }}', '`release.version`'],
        ['{{ release.fields.iamge }}', '`release.fields.image`'],
        ['{{ project.vars.region }}', '`project.vars.REGION`'],
        ['{{ inputs.tikcet }}', '`inputs.ticket`'],
        ["{{ inputs.tikcet | default('x') }}", '`inputs.ticket`'],
        ['{{ input.ticket }}', '`inputs`'],
        ['{{ realease.tag }}', '`release`']
    ])('is suggested for %s', (source, name) => {
        expect(said(source)).toContain(`Did you mean ${name}?`)
    })

    it.each([
        // Nothing like it, or a name only as long as the edits it would take.
        '{{ release.zzz }}',
        '{{ release.fields.qqqqqq }}',
        '{{ release.x }}',
        '{{ elsewhere.tag }}',
        // Not a name to correct: a value has nothing under it.
        '{{ release.tag.lenght }}',
        // A secret input cannot be sent, and a fact Grant does not record is no better a name.
        '{{ inputs.api_ky }}',
        '{{ release.changedPathz }}',
        // A variable's value is no name.
        '{{ project.vars.eu }}'
    ])('is not made up for %s', (source) => {
        expect(said(source)).toBeDefined()
        expect(said(source)).not.toContain('Did you mean')
    })

    it('offers `secrets` for a misspelling of it, where the setting may use one', () => {
        const executor = {
            connection: HTTP,
            kind: 'http.request',
            config: { path: '/deploy', headers: { Authorization: 'Bearer {{ secret.TOKEN }}' } }
        }
        const { errors } = checked({ executor })

        expect(errors.map(({ message }) => message).join()).toContain('Did you mean `secrets`?')
        expect(said('{{ secret.TOKEN }}')).not.toContain('Did you mean')
        // The engine's sentence by its id, and then the one that says which was meant.
        expect(errors.find(({ code }) => code === 'TPL-110')?.words).toEqual({
            message: [
                { id: 'config.header_at', params: { at: 1, length: 13 } },
                { id: 'TPL-110.namespace', params: { name: 'secret' } },
                { id: 'suggest.meant', params: { name: 'secrets' } }
            ]
        })
    })

    it.each([
        ['with an environment', ['staging']],
        ['with none', []]
    ])('suggests only what publishing accepts, for an action %s', (_, environments) => {
        const listed = (keys: Readonly<Record<string, RunName>>, prefix: string): string[] =>
            Object.entries(keys).flatMap(([key, name]) => [
                `${prefix}${key}`,
                ...(typeof name === 'object' && 'keys' in name ? listed(name.keys, `${prefix}${key}.`) : [])
            ])
        // Each listed name with its last letter left off, and a namespace misspelt before a name of it.
        const misspelt = [
            ...listed(RUN_NAMES, '').map((name) => name.slice(0, -1)),
            'enviroment.name',
            'enviroment'
        ]
        const refused = misspelt.flatMap((typo) => {
            const meant = /Did you mean `([^`]+)`/.exec(said(`{{ ${typo} }}`, { environments }) ?? '')?.[1]
            const errors = meant ? mapped(`{{ ${meant} }}`, { environments }) : []

            return errors.some((found) => found.startsWith('error')) ? [`${typo} -> ${meant}`] : []
        })

        expect(refused).toEqual([])
    })

    it('never names a header, whatever a template in one reads', () => {
        const headers = { 'X-Ticket': '{{ release.fields.X_Ticket }}' }
        const { errors } = checked({
            executor: { connection: HTTP, kind: 'http.request', config: { path: '/deploy', headers } }
        })

        expect(errors.map(({ code }) => code)).toEqual(['CFG-210'])
        expect(JSON.stringify(errors)).not.toContain('X-Ticket')
    })

    // Counted, not timed: each search reads every name the project has.
    it('is looked for a few names only, so that a document full of misspelt ones stays linear', () => {
        const { config } = parseConfig(documentOf())
        const action = config?.actions[0]

        if (!config || !action) throw new Error('The test document does not parse')

        const check = runNameCheck(config)
        const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMOPQRSTUVWXYZ'
        const suggested = () =>
            [...letters]
                .flatMap((letter) =>
                    check(action, parseTemplate(`{{ project.vars.REGIO${letter} }}`).ast as TemplateAst)
                )
                .filter(({ message }) => message.includes('Did you mean')).length

        expect(suggested()).toBe(20)
        // Those found are kept, and no more are looked for.
        expect(suggested()).toBe(20)
    })
})
