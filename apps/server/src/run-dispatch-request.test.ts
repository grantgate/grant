// SPDX-License-Identifier: Apache-2.0
import {
    parseConfig,
    RUN_INPUT_NAMES,
    RUN_NAMES,
    type RunName,
    SCHEMA_VERSION
} from '@grantgate/config-model'
import { checkConfig, DEFAULT_GUARDRAILS, type ReleaseRecord, resolveFields } from '@grantgate/core'
import { SecretRef, SecretString } from '@grantgate/expression'
import { describe, expect, it } from 'vitest'
import { buildDispatchRequest, type DispatchFacts, renderChecklist } from './run-dispatch-request.ts'

const CONNECTION = '0193f2c4-0000-7000-8000-00000000c0de'
const TOKEN = 'grant_run_sentinel-token'
const NOW = new Date('2030-01-07T09:00:30Z')

type Document = Record<string, unknown>

interface Change {
    /** Over the action. */
    action?: Document
    fields?: Record<string, string | number | boolean>
    inputs?: Record<string, unknown>
    facts?: Partial<DispatchFacts>
    /** Over the whole document. */
    document?: (document: Record<string, any>) => void
}

const github = {
    connection: CONNECTION,
    kind: 'github.workflow_dispatch',
    config: { workflow: 'deploy.yml' }
}
const http = (config: Document) => ({ connection: CONNECTION, kind: 'http.request', config })

const declared = [
    { key: 'note', label: 'Note', type: 'text' },
    { key: 'count', label: 'Count', type: 'number' },
    { key: 'ratio', label: 'Ratio', type: 'number', validation: { step: 0.5 } },
    { key: 'dry', label: 'Dry', type: 'boolean' },
    { key: 'at', label: 'At', type: 'datetime' },
    {
        key: 'regions',
        label: 'Regions',
        type: 'multiselect',
        options: { static: [{ value: 'a', label: 'A' }] }
    },
    { key: 'target', label: 'Target', type: 'release' },
    { key: 'where', label: 'Where', type: 'environment' },
    { key: 'who', label: 'Who', type: 'user' }
]

function documentOf(action: Document = {}): Document {
    return {
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web app', timezone: 'Asia/Bangkok' },
        variables: [{ key: 'REGION', value: 'eu' }],
        secrets: [{ name: 'TOKEN' }],
        sources: [
            { id: 'docs', connection: CONNECTION, kind: 'github', repo: 'acme/app', defaultBranch: 'main' },
            { id: 'ops', connection: CONNECTION, kind: 'github', repo: 'acme/ops' }
        ],
        environments: [{ id: 'staging', name: 'Staging' }],
        releaseTypes: [
            {
                id: 'web',
                name: 'Web build',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } },
                fields: [
                    { key: 'image', label: 'Image', type: 'text' },
                    { key: 'note', label: 'Note', type: 'text' }
                ]
            }
        ],
        actions: [
            {
                id: 'ship',
                label: 'Ship',
                availability: { releaseTypes: ['web'], environments: ['staging'] },
                inputs: declared,
                executor: github,
                ...action
            }
        ]
    }
}

function factsOf({
    action,
    fields = { image: 'web:1.2.0' },
    inputs = {},
    facts,
    document: change
}: Change = {}): DispatchFacts {
    const document = documentOf(action)
    change?.(document)
    const { config, issues } = parseConfig(document)
    if (!config) throw new Error(JSON.stringify(issues))
    const [settings] = config.actions
    const [environment] = config.environments
    if (!settings || !environment) throw new Error('nothing to run')
    const release: ReleaseRecord = {
        id: 'release-1',
        orgId: 'org-1',
        projectId: 'project-1',
        releaseTypeId: 'web',
        tag: 'v1.2.0',
        version: {
            raw: '1.2.0',
            scheme: 'semver',
            major: 1,
            minor: 2,
            patch: 0,
            prerelease: [],
            build: []
        },
        versionSort: '',
        commitSha: 'a'.repeat(40),
        ref: 'refs/heads/main',
        url: null,
        status: 'ready',
        source: 'api',
        fields,
        revision: 1,
        configRevisionId: 'revision-1',
        announcedBy: 'token:1',
        supersededBy: null,
        authors: [],
        changes: [],
        changesCount: 0,
        buildUrl: null,
        enrichedAt: null,
        readyAt: null,
        createdAt: new Date('2030-01-07T08:00:00Z'),
        updatedAt: new Date('2030-01-07T08:00:00Z'),
        rowVersion: 1,
        buildPending: false,
        buildAttempt: null
    }

    return {
        run: { id: 'run-1', number: 7 },
        snapshot: {
            document,
            config,
            action: settings,
            environment,
            admission: {
                projectId: 'project-1',
                releaseId: 'release-1',
                actionId: 'ship',
                environmentId: 'staging',
                configRevisionId: 'revision-1',
                releaseRevision: 1,
                // As stored: a release, an environment or a user cannot be submitted yet.
                inputs: inputs as Record<string, never>,
                reason: 'Fix the login page',
                approvalsRequired: 0,
                expiresAt: null,
                queuedAt: NOW,
                dispatchAt: NOW
            }
        },
        project: {
            id: 'project-1',
            orgId: 'org-1',
            slug: 'web',
            name: 'Web app',
            publishedRevisionId: 'revision-1',
            revisionSeq: 1,
            archived: false
        },
        release,
        // It has been to staging, so that the names of that hold something.
        deploymentRuns: [
            {
                releaseId: release.id,
                environmentId: 'staging',
                actionId: 'ship',
                releaseRevision: release.revision,
                number: 6,
                status: 'succeeded' as const,
                finishedAt: NOW
            }
        ],
        calendar: {
            frozen: false,
            freezeReason: null,
            freezeEndsAt: null,
            withinBusinessHours: null,
            outsideHoursPolicy: null
        } as DispatchFacts['calendar'],
        now: NOW,
        source: 'web',
        actor: {
            id: 'user-1',
            name: 'Alex Reyes',
            email: 'alex@acme.test',
            orgRole: 'member',
            roles: ['deployer']
        },
        approvers: [
            { name: 'Sam Ito', email: 'sam@acme.test' },
            { name: 'Kim Park', email: null }
        ],
        attempt: 1,
        baseUrl: 'https://grant.test/',
        ...facts
    }
}

function built(change: Change = {}) {
    const outcome = buildDispatchRequest(factsOf(change))
    if (!outcome.ok) throw new Error(outcome.message)
    return outcome
}

const requestOf = (change: Change = {}) => built(change).request(TOKEN)

describe('the request of a GitHub workflow', () => {
    it('is made of the admitted settings, the release and the run', () => {
        const mapping = {
            tag: '{{ release.tag }}',
            by: '{{ run.requestedBy.name }}',
            env: '{{ environment.id }}'
        }

        expect(requestOf({ action: { mapping } })).toEqual({
            run: {
                id: 'run-1',
                number: 7,
                url: 'https://grant.test/projects/web/runs/7?org=org-1',
                actor: { id: 'user-1', label: 'Alex Reyes' },
                environmentId: 'staging',
                source: 'web'
            },
            release: { tag: 'v1.2.0', version: '1.2.0', commitSha: 'a'.repeat(40) },
            action: { id: 'ship', label: 'Ship' },
            config: { workflow: 'deploy.yml', repo: 'acme/app', ref: 'main' },
            mapping: { kind: 'inputs', values: { tag: 'v1.2.0', by: 'Alex Reyes', env: 'staging' } },
            grantContext: {
                v: 1,
                runId: 'run-1',
                runUrl: 'https://grant.test/projects/web/runs/7?org=org-1',
                callbackUrl: 'https://grant.test/api/v1/runs/run-1',
                token: TOKEN
            },
            resultMode: 'provider_status',
            idempotencyKey: 'run-1'
        })
    })

    it('takes a repository and ref of its own, and never the branch of another repository', () => {
        const config = (more: Document) =>
            requestOf({ action: { executor: { ...github, config: { workflow: 'deploy.yml', ...more } } } })
                .config

        expect(config({ repo: 'Acme/App' })).toMatchObject({ repo: 'Acme/App', ref: 'main' })
        expect(config({ repo: 'acme/ops' })).toEqual({ workflow: 'deploy.yml', repo: 'acme/ops' })
        expect(config({ repo: 'acme/ops', ref: 'release/{{ release.version.major }}' })).toMatchObject({
            ref: 'release/1'
        })
    })

    it('has no grant_context when the action turns it off', () => {
        const config = { workflow: 'deploy.yml', includeGrantContext: false }

        expect(requestOf({ action: { executor: { ...github, config } } })).not.toHaveProperty('grantContext')
    })

    it('sends no mapping when the action has none', () => {
        expect(requestOf().mapping).toEqual({ kind: 'none' })
    })

    it('carries the run timeout and whether to wait for a result', () => {
        expect(built()).toMatchObject({ timeoutMs: 2 * 3_600_000, fireAndForget: false })
        const forget = built({ action: { result: { mode: 'fire_and_forget', timeout: '30m' } } })

        expect(forget).toMatchObject({ timeoutMs: 1_800_000, fireAndForget: true })
        expect(forget.request(TOKEN).resultMode).toBe('fire_and_forget')
    })
})

describe('the request of an HTTP call', () => {
    const config = {
        path: '/deploy/{{ release.tag }}?env={{ environment.id }}',
        headers: { 'X-By': '{{ actor.email }}', 'X-Key': 'Key {{ secrets.TOKEN }}' },
        auth: { type: 'bearer', secret: '{{ secrets.TOKEN }}' },
        success: { statusCodes: [202] }
    }

    it('renders each setting for where it stands, and leaves secrets as references', () => {
        const request = requestOf({ action: { executor: http(config) } })

        expect(request.config).toEqual({
            path: '/deploy/v1.2.0?env=staging',
            headers: {
                'X-By': 'alex@acme.test',
                'X-Key': new SecretString(['Key ', new SecretRef('TOKEN')])
            },
            auth: { type: 'bearer', secret: new SecretRef('TOKEN') },
            success: { statusCodes: [202] }
        })
        expect(request.resultMode).toBe('callback')
    })

    it('encodes what goes into the path', () => {
        const request = requestOf({
            action: { executor: http({ path: '/deploy/{{ release.fields.image }}' }) },
            fields: { image: 'a b/c?d' }
        })

        expect(request.config).toEqual({ path: '/deploy/a%20b%2Fc%3Fd' })
    })

    it('keeps the type of each value of the body', () => {
        const mapping = {
            count: '{{ inputs.count }}',
            ratio: '{{ inputs.ratio }}',
            dry: '{{ inputs.dry }}',
            at: '{{ inputs.at }}',
            regions: '{{ inputs.regions }}',
            note: '{{ inputs.note }}',
            text: 'n={{ inputs.count }}',
            fixed: { list: [1, true, 'x'] }
        }
        const inputs = {
            count: 3,
            ratio: 0.5,
            dry: false,
            at: '2030-01-08T10:00:00+07:00',
            regions: ['a'],
            note: null
        }

        expect(requestOf({ action: { executor: http({}), mapping }, inputs }).mapping).toEqual({
            kind: 'json',
            value: {
                count: 3n,
                ratio: 0.5,
                dry: false,
                at: new Date('2030-01-08T03:00:00Z'),
                regions: ['a'],
                note: null,
                text: 'n=3',
                fixed: { list: [1, true, 'x'] }
            }
        })
    })

    it('writes a list the release was told none of as empty, though a condition reads it as null', () => {
        const mapping = {
            changes: '{{ release.changes }}',
            authors: '{{ release.authors }}',
            more: '{{ release.changesTruncated }}'
        }

        expect(requestOf({ action: { executor: http({}), mapping } }).mapping).toEqual({
            kind: 'json',
            value: { changes: [], authors: [], more: false }
        })
    })
})

describe('the words of a checklist', () => {
    const action = { executor: { kind: 'manual.checklist' }, result: { mode: 'manual' } }
    const wordsOf = (instructions: string, text: string, fields: Record<string, string> = {}) =>
        renderChecklist(factsOf({ action, fields }), {
            instructions,
            items: [{ id: 'a', text, required: true }],
            completedBy: 'runners',
            requireAllRequired: true
        })

    it('may leave the instructions empty, and takes texts of up to 5000 characters', () => {
        const note = 'x'.repeat(5000)

        expect(
            wordsOf('{{ release.fields.none | default("") }}', '{{ release.fields.note }}', { note })
        ).toEqual({ ok: true, text: { instructions: '', items: { a: note } } })
    })

    it.each([
        ['names a secret', '{{ secrets.TOKEN }}', '', 'refers to a secret where none may be used'],
        ['comes out too long', '{{ release.fields.note }}', 'sentinel'.repeat(626), 'more than is allowed'],
        ['cannot be stored', '{{ release.fields.note }}', 'sentinel\uD800', 'cannot be stored']
    ])('are refused when one %s, quoting no value', (_case, template, note, why) => {
        for (const [outcome, field] of [
            [wordsOf(template, 'Check', { note }), 'executor.config.instructions'],
            [wordsOf('', template, { note }), 'executor.config.items[0].text']
        ] as const) {
            const message = outcome.ok ? '' : outcome.message

            expect(message).toContain(`\`${field}\` of the action \`ship\``)
            expect(message).toContain(why)
            expect(message).toContain('so this run was not started')
            expect(message).not.toContain('sentinel')
        }
    })
})

describe('a template that cannot be rendered', () => {
    const SENTINEL = 'sentinel-value'
    const refusal = (change: Change) => {
        const outcome = buildDispatchRequest(factsOf(change))
        if (outcome.ok) throw new Error('rendered')
        return outcome.message
    }

    it('says which field and what to do', () => {
        expect(refusal({ action: { mapping: { note: '{{ release.fields.note }}' } } })).toBe(
            'The template in `mapping.note` of the action `ship` reads a value this run does not have: give it a `default` filter, or correct the name it reads, so this run was not sent. Correct the action, publish, then start a new run.'
        )
    })

    it.each([
        [
            'a line break for a header',
            { headers: { 'X-Note': '{{ release.fields.note }}' } },
            `${SENTINEL}\r\nX-Other: 1`,
            'header 1 of `executor.config.headers` (a name of 6 characters)',
            'a line break or a control character'
        ],
        [
            'a path that leaves its place',
            { path: '/deploy/{{ release.fields.note }}' },
            '..',
            '`executor.config.path`',
            'usable URL path'
        ],
        [
            'more than may be sent',
            // A token pasted where the name belongs is not repeated either.
            { headers: { 'X-Ok': '1', ghp_sentinel: '{{ release.fields.note }}' } },
            SENTINEL.repeat(1000),
            'header 2 of `executor.config.headers` (a name of 12 characters)',
            'more than is allowed'
        ]
    ])('quotes no value: %s', (_case, config, note, where, why) => {
        const message = refusal({ action: { executor: http(config) }, fields: { note } })

        expect(message).toContain(`The template in ${where} of the action \`ship\``)
        expect(message).toContain(why)
        expect(message).not.toContain(SENTINEL)
        expect(message).not.toMatch(/ghp_sentinel|X-Note/)
        expect(message).not.toMatch(/TPL-|release\.fields/)
    })

    // Publishing refuses these now; a configuration published before may still hold them.
    it.each([
        ['the path', { path: '/a/{{ secrets.TOKEN }}' }, 'executor.config.path'],
        ['a link label', { links: [{ label: '{{ secrets.TOKEN }}' }] }, 'executor.config.links[0].label'],
        [
            'the header the credential goes into',
            { auth: { type: 'header', name: '{{ secrets.TOKEN }}' } },
            'executor.config.auth.name'
        ]
    ])('names no secret in %s', (_case, config, field) => {
        expect(refusal({ action: { executor: http(config) } })).toContain(
            `\`${field}\` of the action \`ship\` refers to a secret where none may be used`
        )
    })

    it('leaves empty what is not known yet, as a configuration published before may ask', () => {
        const mapping = {
            link: '{{ run.externalUrl }}',
            took: '{{ run.durationSeconds }}',
            from: '{{ run.startedAt }}{{ run.finishedAt }}'
        }

        expect(requestOf({ action: { mapping } }).mapping).toEqual({
            kind: 'inputs',
            values: { link: '', took: '', from: '' }
        })
    })

    it('finds the one value of a list or a map that failed', () => {
        const mapping = { list: ['{{ release.tag }}', { deep: '{{ release.fields.note }}' }] }

        expect(refusal({ action: { executor: http({}), mapping } })).toContain('`mapping.list[1].deep`')
    })

    it('names the whole mapping when only all of it is too large', () => {
        const value = '{{ release.fields.note }}'
        const mapping = { one: value, two: value }

        expect(refusal({ action: { mapping }, fields: { note: 'x'.repeat(40_000) } })).toContain(
            '`mapping` of the action'
        )
    })
})

describe('a template that publishing accepts', () => {
    const paths = [
        'release.id release.tag release.type release.typeName release.status release.revision',
        'release.source release.url release.createdAt release.version release.version.raw',
        'release.version.scheme release.version.major release.version.minor release.version.patch',
        'release.version.prerelease release.version.build release.commit release.commit.sha',
        'release.commit.shortSha release.commit.branch release.fields release.fields.image',
        'project.id project.slug project.name project.timezone project.vars project.vars.REGION',
        'environment.id environment.name environment.order environment.protected environment.frozen',
        'environment.freezeReason environment.locked environment.lockReason',
        'environment.withinBusinessHours action.id action.label action.style action.executorKind',
        'actor.id actor.email actor.name actor.orgRole actor.source actor.roles actor.roles[0]',
        'actor.groups run.id run.number run.url run.status run.attempt run.reason run.requestedBy',
        'run.requestedBy.email run.requestedBy.name run.approvedBy run.approvedBy[0].email now',
        'inputs inputs.note inputs.count inputs.dry inputs.at inputs.regions inputs.regions[0]',
        'inputs.target.tag inputs.where.id inputs.where.name inputs.who.email'
    ]
        .join(' ')
        .split(' ')
    const inputs = {
        note: 'n',
        count: 1,
        ratio: null,
        dry: true,
        at: '2030-01-08T10:00:00Z',
        regions: ['a'],
        target: { tag: 'v1' },
        where: { id: 'staging', name: 'Staging' },
        who: { email: 'sam@acme.test' }
    }
    const context = {
        connections: new Map([
            [
                CONNECTION,
                {
                    kind: 'github',
                    capabilities: ['executor', 'scm'],
                    executorKinds: ['github.workflow_dispatch']
                }
            ]
        ]),
        guardrails: DEFAULT_GUARDRAILS
    }

    it.each(paths)('renders at dispatch: %s', (path) => {
        const action = { mapping: { value: `{{ ${path} }}` } }

        const { errors } = checkConfig(documentOf(action), context)

        // Some of the inputs read here are of types that can't be run yet (CFG-506).
        expect(errors.filter(({ code }) => code !== 'CFG-506')).toEqual([])
        expect(buildDispatchRequest(factsOf({ action, inputs }))).toMatchObject({ ok: true })
    })
})

/** Where what a run renders under a name differs from what publishing is told the name holds. */
function differences(value: unknown, name: RunName, path: string): string[] {
    const map =
        typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)

    if (name === 'open') return []
    if (name === 'after_sending') return value === null ? [] : [`${path} has a value before it is sent`]
    if (name === 'value') return map ? [`${path} has names of its own, which are not listed`] : []
    if (typeof name === 'object' && 'list' in name) {
        if (!Array.isArray(value)) return [`${path} is not a list`]

        return value.flatMap((each, at) => differences(each, name.list, `${path}[${at}]`))
    }
    if (!map) return [`${path} is not a map`]
    // Their names are the project's own.
    if (typeof name !== 'object') return []

    const rendered = value as Record<string, unknown>
    const listed = Object.entries(name.keys).filter(([, each]) => each !== 'unrecorded')
    const unlisted = Object.keys(rendered).filter((key) => !listed.some(([each]) => each === key))

    return [
        ...unlisted.map((key) => `${path}.${key} is rendered and not listed`),
        ...listed.flatMap(([key, each]) =>
            Object.hasOwn(rendered, key)
                ? differences(rendered[key], each, `${path}.${key}`)
                : [`${path}.${key} is listed and not rendered`]
        )
    ]
}

// Publishing refuses a template by these names: one more or fewer on either side misjudges it.
describe('the names publishing judges a template by', () => {
    const submitted = {
        note: 'x',
        count: 2,
        ratio: 0.5,
        dry: true,
        at: '2030-01-07T10:00:00Z',
        regions: ['a']
    }

    /** Every namespace as a run with every value renders it. */
    function renderedNames() {
        const mapping = Object.fromEntries(Object.keys(RUN_NAMES).map((name) => [name, `{{ ${name} }}`]))
        const inputs = [...declared, { key: 'token', label: 'Token', type: 'secret' }]
        const { mapping: sent } = requestOf({
            action: { executor: http({}), mapping, inputs },
            inputs: { ...submitted, target: null, where: null, who: null }
        })
        if (sent.kind !== 'json') throw new Error('the mapping is not a body')

        return sent.value as Record<string, unknown>
    }

    it('are the names a run renders, no more and no fewer', () => {
        const rendered = renderedNames()

        expect(
            Object.entries(RUN_NAMES).flatMap(([namespace, name]) =>
                differences(rendered[namespace], name, namespace)
            )
        ).toEqual([])
    })

    it('are those of its inputs, by the type of each, and none of a secret', () => {
        const inputs = renderedNames().inputs as Record<string, unknown>

        expect(Object.keys(inputs).sort()).toEqual(declared.map(({ key }) => key).sort())
        expect(
            declared.flatMap(({ key, type }) => {
                const name = RUN_INPUT_NAMES[type as keyof typeof RUN_INPUT_NAMES]

                // A release, an environment or a user cannot be submitted yet, so there is none to compare.
                return name === null || inputs[key] === null
                    ? []
                    : differences(inputs[key], name, `inputs.${key}`)
            })
        ).toEqual([])
        expect(RUN_INPUT_NAMES.secret).toBeNull()
    })
})

// What publish says of a template's names, against what runs of the action can render.
describe('publishing and rendering agree on the names a template reads', () => {
    /**
     * Releases of `web`, which has every field, and of `api`, which has fewer and holds `meta` as text. A
     * default fills `channel` and `label` on both, and `branch` only where the announce had a ref.
     */
    const twoTypes = (document: Record<string, any>) => {
        const [web] = document.releaseTypes
        const field = (key: string, more: Record<string, unknown> = {}) => ({
            key,
            label: key,
            type: 'text',
            ...more
        })
        const filled = [
            field('channel', { default: 'stable' }),
            field('label', { default: 'v-{{ release.tag }}' })
        ]

        web.fields = [
            field('image', { required: true }),
            field('note'),
            field('meta', { type: 'json', required: true }),
            field('extra', { type: 'json', default: '{}' }),
            field('branch', { default: '{{ release.ref }}' }),
            ...filled
        ]
        document.releaseTypes.push({
            ...web,
            id: 'api',
            matching: { tagPattern: { value: 'api-v*' } },
            fields: [web.fields[0], field('meta', { required: true }), web.fields[3], ...filled]
        })
    }
    const options = { static: [{ value: 'a', label: 'A' }] }
    const inputs = [
        ...declared,
        { key: 'zones', label: 'Zones', type: 'multiselect', options, required: true },
        {
            key: 'shown',
            label: 'Shown',
            type: 'multiselect',
            options,
            required: true,
            visibleWhen: "release.tag != ''"
        },
        { key: 'token', label: 'Token', type: 'secret' }
    ]
    const submitted = {
        note: 'x',
        count: 2,
        ratio: 0.5,
        dry: true,
        at: '2030-01-07T10:00:00Z',
        regions: ['a'],
        zones: ['a']
    }
    /** As stored: every input but a secret, null where none was submitted. */
    const stored = (values: Record<string, unknown>) =>
        Object.fromEntries(
            inputs.flatMap(({ key, type }) => (type === 'secret' ? [] : [[key, values[key] ?? null]]))
        )

    interface Allowed {
        environments: string[]
        statuses: string[]
    }

    const actionOf = (source: string, { environments, statuses }: Allowed) => ({
        executor: http({}),
        mapping: { value: source },
        inputs,
        availability: { releaseTypes: ['web', 'api'], environments, releaseStatuses: statuses }
    })

    /** The fields an announce of `sent` would store for a release of this type. */
    function announced({ config }: DispatchFacts['snapshot'], release: ReleaseRecord, sent: object) {
        const type = config.releaseTypes.find(({ id }) => id === release.releaseTypeId)
        if (!type) throw new Error('no such release type')

        const { fields } = resolveFields(
            type.fields,
            { fields: sent },
            {
                tag: release.tag,
                type: type.id,
                version: release.version,
                ...(release.commitSha && { commit: { sha: release.commitSha } }),
                ...(release.ref && { ref: release.ref })
            }
        )

        return fields
    }

    /**
     * Runs the action can have: one with every name present, one of each type with all that may be left out
     * left out, and one of a release still building where the action takes it.
     */
    function runsOf(source: string, allowed: Allowed): Change[] {
        const run: Change = { action: actionOf(source, allowed), document: twoTypes }
        // Release, environment and user values cannot be submitted yet: as they are to be.
        const full = stored({
            ...submitted,
            shown: ['a'],
            target: { id: 'r', tag: 'v1', version: {}, commit: {}, fields: {} },
            where: { id: 'staging', name: 'Staging' },
            who: { id: 'u', email: 'a@acme.test', name: 'A' }
        })
        const required = stored({ zones: ['a'] })
        const filled = factsOf({ ...run, inputs: full })
        const emptied = factsOf({ ...run, inputs: required })
        const none = allowed.environments.length === 0
        const without = (facts: DispatchFacts) =>
            none ? { ...facts.snapshot, environment: null } : facts.snapshot
        const authors = [{ name: 'Ann', login: 'ann', commits: 2 }]
        const change = { sha: 'a1b2c3d', message: 'x', authorName: 'Ann', authorLogin: null, prNumber: 7 }
        const changes = [{ ...change, prUrl: null, issueKeys: ['WEB-1'], committedAt: null }]
        const release = {
            ...filled.release,
            url: 'https://acme.test/releases/1',
            buildUrl: 'https://ci.acme.test/1',
            authors,
            changes,
            changesCount: 1
        }
        const everything = {
            image: 'web:1.2.0',
            note: 'n',
            meta: { sha: 'x' },
            extra: { sha: 'x' },
            channel: 'beta',
            branch: 'main'
        }
        const bare = { ...filled.release, commitSha: null, ref: null, url: null }
        const nobody = { ...filled.actor, name: null, email: null, orgRole: null, roles: [] }
        const sparse = (releaseTypeId: string, sent: object, status = 'ready' as const) => {
            const each = { ...bare, releaseTypeId, status }

            return {
                ...run,
                inputs: required,
                facts: {
                    release: { ...each, fields: announced(emptied.snapshot, each, sent) },
                    snapshot: without(emptied),
                    actor: nobody,
                    approvers: []
                }
            }
        }

        return [
            {
                ...run,
                inputs: full,
                facts: {
                    release: { ...release, fields: announced(filled.snapshot, release, everything) },
                    snapshot: without(filled)
                }
            },
            sparse('web', { image: 'web:1.2.0', meta: { sha: 'x' } }),
            sparse('api', { image: 'web:1.2.0', meta: 'plain' }),
            ...(allowed.statuses.includes('building') ? [sparse('web', {}, 'building' as 'ready')] : [])
        ]
    }

    function verdictOf(source: string, allowed: Allowed) {
        const document = documentOf(actionOf(source, allowed))
        twoTypes(document)
        const { errors, warnings } = checkConfig(document, {
            connections: new Map([
                [CONNECTION, { kind: 'http', capabilities: ['executor'], executorKinds: ['http.request'] }]
            ]),
            guardrails: DEFAULT_GUARDRAILS
        })
        const about = (issues: typeof errors) =>
            issues.some(({ pointer }) => pointer.join('.') === 'actions.0.mapping.value')

        return about(errors) ? 'error' : about(warnings) ? 'warning' : 'accepted'
    }

    const renderedBy = (source: string, allowed: Allowed) =>
        runsOf(source, allowed).map((change) => buildDispatchRequest(factsOf(change)))

    /** Every name under `path`, with a misspelt one beside those that have names of their own. */
    function namesUnder(name: RunName, path: string): string[] {
        if (typeof name === 'object' && 'keys' in name) {
            return [
                path,
                `${path}.nope`,
                ...Object.entries(name.keys).flatMap(([key, each]) => namesUnder(each, `${path}.${key}`))
            ]
        }
        if (typeof name === 'object') return [path, `${path}.nope`, ...namesUnder(name.list, `${path}[0]`)]
        if (name === 'fields') {
            const fields = [
                'image',
                'note',
                'meta',
                'meta.sha',
                'extra',
                'extra.sha',
                'channel',
                'label',
                'branch',
                'nope'
            ]

            return [path, ...fields.map((field) => `${path}.${field}`)]
        }
        if (name === 'vars') return [path, `${path}.REGION`, `${path}.NOPE`]
        if (name !== 'inputs') return name === 'value' ? [path, `${path}.nope`] : [path]

        return [
            path,
            `${path}.nope`,
            ...inputs.flatMap(({ key, type }) => {
                const holds = RUN_INPUT_NAMES[type as keyof typeof RUN_INPUT_NAMES]

                return holds === null || holds === 'open'
                    ? [`${path}.${key}`]
                    : namesUnder(holds, `${path}.${key}`)
            })
        ]
    }

    const names = Object.entries(RUN_NAMES).flatMap(([namespace, name]) => namesUnder(name, namespace))

    /** A list may be shorter than the index read, which nothing says beforehand. */
    const beyond = (source: string) =>
        /(roles|approvedBy|regions|zones|shown|authors|changes|issues)\[/.test(source)

    it.each([
        ['with an environment', { environments: ['staging'], statuses: ['ready'] }],
        ['with none', { environments: [], statuses: ['ready'] }],
        [
            'that also runs on a building release',
            { environments: ['staging'], statuses: ['ready', 'building'] }
        ]
    ])('for every name, listed or not, for an action %s', { timeout: 120_000 }, (_, allowed) => {
        const disagreements = names
            .flatMap((name) => [`{{ ${name} }}`, `{{ ${name} | default('x') }}`])
            .flatMap((source) => {
                const verdict = verdictOf(source, allowed)
                const built = renderedBy(source, allowed)
                const ran = built.map((outcome) => outcome.ok)
                const said = `${verdict} ${source} rendered ${ran}`

                // Null before the run is sent: it renders, with nothing in it.
                if (
                    verdict === 'error' &&
                    /run\.(startedAt|finishedAt|durationSeconds|externalUrl)/.test(source)
                ) {
                    const values = built.map((outcome) => {
                        const sent = outcome.ok ? outcome.request(TOKEN).mapping : undefined

                        return sent?.kind === 'json' ? (sent.value as { value: unknown }).value : 'none'
                    })

                    return values.every((value) => value === null) ? [] : [said]
                }
                if (verdict === 'error') return ran.some(Boolean) ? [said] : []
                if (verdict === 'accepted') {
                    return (beyond(source) ? ran[0] : ran.every(Boolean)) ? [] : [said]
                }
                // With a `default` a warning says the name is never there; without one, that some run fails.
                if (source.includes('default(')) return ran.every(Boolean) ? [] : [said]

                return ran[0] && !ran.every(Boolean) ? [] : [said]
            })

        expect(disagreements).toEqual([])
    })

    it.each([
        ['Deploy {{ release.tag }}', 'accepted'],
        ['{{ release.nope }}', 'error'],
        ["{{ run.externalUrl | default('') }}", 'error'],
        ["{{ run.externalUrl | default('') | trim }}", 'error'],
        ['{{ actor.groups | join }}', 'error'],
        ['{{ actor.groups }}', 'accepted'],
        ['{{ environment }}', 'accepted'],
        ['{{ environment }}', 'error', [] as string[]]
    ])('for a checklist item %j', (text, verdict, environments = ['staging']) => {
        const checklist = { instructions: '', items: [{ id: 'a', text }] }
        const executor = { connection: CONNECTION, kind: 'manual.checklist', config: checklist }
        const availability = { releaseTypes: ['web'], environments }
        const action = { executor, result: { mode: 'manual' }, availability }
        const run = factsOf({ action })
        const facts = environments.length ? run : { ...run, snapshot: { ...run.snapshot, environment: null } }
        const { errors } = checkConfig(documentOf(action), {
            connections: new Map([
                [
                    CONNECTION,
                    { kind: 'manual', capabilities: ['executor'], executorKinds: ['manual.checklist'] }
                ]
            ]),
            guardrails: DEFAULT_GUARDRAILS
        })

        const settings = errors.filter(({ pointer }) => pointer.includes('config'))

        expect(settings.length > 0 ? 'error' : 'accepted').toBe(verdict)
        expect(renderChecklist(facts, checklist as Parameters<typeof renderChecklist>[1]).ok).toBe(
            verdict === 'accepted'
        )
    })
})
