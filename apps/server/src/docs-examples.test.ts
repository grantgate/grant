// SPDX-License-Identifier: Apache-2.0
// The examples of the public docs, run (.plan/07 §15): read from the pages themselves, so that a page cannot
// say what the code does not do. A new fenced block has to be run here, or listed with why it is not.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { runInNewContext } from 'node:vm'
import {
    PROJECT_CONFIG_SCHEMA_ID,
    parseConfig,
    projectConfigJsonSchemaText,
    SCHEMA_VERSION,
    UNRECORDED_RELEASE_FACTS
} from '@grantgate/config-model'
import { MASK } from '@grantgate/connector-sdk'
import { createTestContext, fakeGitHub } from '@grantgate/connector-sdk/testing'
import {
    checkConfig,
    type DeploymentRun,
    type ReleaseRecord,
    releaseNamespace,
    runRuleContext
} from '@grantgate/core'
import { openSqlite } from '@grantgate/db'
import { type ContextId, compileCel, evaluateCel, render } from '@grantgate/expression'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from './app.ts'
import { MODULES } from './connectors.ts'
import { dryRun } from './dry-run.docs.ts'
import { LEGACY_SECRET_NAME } from './legacy-release-routes.ts'
import { legacyReleaseSetting } from './legacy-release-setting.ts'
import { CHECK_CONTEXT } from './project-config.ts'
import {
    appFor,
    BASE,
    clock,
    grant,
    person,
    publish,
    setUp,
    store,
    tearDown
} from './run-decision.fixtures.ts'
import { actionFor, connect, HTTP_URL, startProviders } from './run-dispatch-job.fixtures.ts'
import { buildDispatchRequest, type DispatchFacts } from './run-dispatch-request.ts'

// ── The pages ──────────────────────────────────────────────────────────────────────────────────────

const DOCS = join(import.meta.dirname, '../../docs/src/content/docs')

interface Fence {
    page: string
    section: string
    language: string
    body: string
}

interface Row {
    page: string
    section: string
    /** By column heading, with the marks of a code span and of an escaped `|` taken off. */
    cells: Record<string, string>
}

const cellsOf = (line: string) =>
    line
        .split(/(?<!\\)\|/)
        .slice(1, -1)
        .map((cell) => {
            const text = cell.trim().replaceAll('\\|', '|')

            return text.startsWith('`') && text.endsWith('`') ? text.slice(1, -1) : text
        })

const fences: Fence[] = []
const rows: Row[] = []
/** The prose of each section, by `page#heading`. */
const prose = new Map<string, string>()

for (const page of readdirSync(DOCS, { recursive: true, encoding: 'utf8' }).sort()) {
    if (!/\.mdx?$/.test(page)) continue

    let section = ''
    let fence: (Fence & { indent: number; close: string }) | undefined
    let columns: string[] | undefined

    for (const line of readFileSync(join(DOCS, page), 'utf8').split('\n')) {
        if (fence) {
            if (line.trim() === fence.close) {
                fences.push(fence)
                fence = undefined
            } else {
                fence.body += `${line.slice(fence.indent)}\n`
            }
            continue
        }

        const opened = /^( *)(```+|~~~+) *([\w-]*)/.exec(line)

        if (opened) {
            const [, indent = '', close = '', language = ''] = opened
            fence = { page, section, language, body: '', indent: indent.length, close }
        } else if (/^#{2,} /.test(line)) {
            section = line.replace(/^#+ /, '')
        } else if (line.startsWith('|')) {
            const cells = cellsOf(line)

            if (!columns) {
                columns = cells
            } else if (!cells.every((cell) => /^:?-+:?$/.test(cell))) {
                const named = columns.map((column, i) => [column, cells[i] ?? ''])
                rows.push({ page, section, cells: Object.fromEntries(named) })
            }
            continue
        } else {
            const key = `${page}#${section}`
            prose.set(key, `${prose.get(key) ?? ''} ${line}`)
        }

        columns = undefined
    }
}

function block(page: string, section: string, language: string, at = 0): string {
    const found = fences.filter(
        (each) => each.page === page && each.section === section && each.language === language
    )[at]

    if (!found) throw new Error(`${page} has no ${language} block ${at + 1} under "${section}"`)

    return found.body
}

const table = (page: string, section: string) => {
    const found = rows.filter((row) => row.page === page && row.section === section)

    if (found.length === 0) throw new Error(`${page} has no table under "${section}"`)

    return found
}

const RUN_HERE = [
    'connectors/github.md#Action settings:json',
    'connectors/github.md#An example:json',
    'connectors/github.md#An example:json',
    'connectors/github.md#The workflow:yaml',
    'connectors/http.md#Action settings:json',
    'connectors/http.md#An example:json',
    'connectors/http.md#An example:http',
    'connectors/http.md#An example:json',
    'index.md#Editing with the JSON Schema:json',
    'index.md#Trying an action:js',
    'older-release-route.md#Turn it on:json',
    'passkeys.md#A lost passkey:sql',
    'passkeys.md#A lost passkey:sql'
]
const NOT_RUN = [
    // Commands of Docker and the GitHub CLI against the published image, which no test has.
    'container-image.md#Run it with Compose:sh',
    'container-image.md#Run it with Compose:sh',
    'container-image.md#Or with docker run:sh',
    'container-image.md#A volume from an earlier build:sh',
    'container-image.md#Check where an image came from:sh',
    'container-image.md#Check where an image came from:sh',
    'container-image.md#Pin a digest:sh',
    'container-image.md#Build it yourself:sh',
    // A step of GitHub Actions, run by its runner.
    'connectors/github.md#Report from the workflow:yaml',
    // A call to a running server; legacy-release-routes.test.ts sends such payloads.
    'older-release-route.md#`release-ready`:sh'
]

it('runs every fenced block of the docs, or says why not', () => {
    const found = fences.map(({ page, section, language }) => `${page}#${section}:${language}`)

    expect(found.sort()).toEqual([...RUN_HERE, ...NOT_RUN].sort())
})

// ── A project to run them in ───────────────────────────────────────────────────────────────────────

const GITHUB = '0193f2c4-0000-7000-8000-000000000001'
const HTTP = '0193f2c4-0000-7000-8000-000000000002'
const SLACK = '0193f2c4-0000-7000-8000-000000000003'
const NOW = new Date('2026-12-25T10:00:00Z')

const connections = new Map([
    [GITHUB, { kind: 'github', capabilities: ['executor'], executorKinds: ['github.workflow_dispatch'] }],
    [HTTP, { kind: 'http', capabilities: ['executor'], executorKinds: ['http.request'] }],
    [SLACK, { kind: 'slack', capabilities: ['notifier'], executorKinds: [] }]
])

interface Example {
    slug?: string
    connection?: string
    config?: Record<string, unknown>
    mapping?: Record<string, unknown>
    visibleWhen?: string
    inputVisibleWhen?: string
    rule?: string
    route?: string
}

/** A project with nothing for publishing to warn of but what an example brings. */
function documentOf(example: Example) {
    const connection = example.connection ?? GITHUB

    return {
        schemaVersion: SCHEMA_VERSION,
        project: { slug: example.slug ?? 'app', name: 'App', defaultChannel: 'releases' },
        environments: [
            {
                id: 'production',
                name: 'Production',
                protected: true,
                policies: { approvals: { required: 1 } }
            },
            { id: 'staging', name: 'Staging' }
        ],
        releaseTypes: [
            {
                id: 'web',
                name: 'Web',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: '*' } },
                fields: [
                    { key: 'image', label: 'Image', type: 'image_ref', required: true },
                    { key: 'migration', label: 'Migration', type: 'text' }
                ]
            }
        ],
        secrets: [{ name: 'API_TOKEN' }, { name: 'DEPLOY_HOOK_TOKEN' }],
        channels: [{ id: 'releases', connection: SLACK, kind: 'slack', target: 'C1' }],
        actions: [
            {
                id: 'deploy',
                label: 'Deploy',
                availability: {
                    releaseTypes: ['web'],
                    environments: ['production', 'staging'],
                    visibleWhen: example.visibleWhen ?? null
                },
                inputs: [
                    {
                        key: 'strategy',
                        label: 'Strategy',
                        type: 'select',
                        required: true,
                        options: { static: [{ value: 'canary', label: 'Canary' }] }
                    },
                    { key: 'percentage', label: 'Percentage', type: 'number', required: true },
                    {
                        key: 'replicas',
                        label: 'Replicas',
                        type: 'number',
                        required: true,
                        visibleWhen: example.inputVisibleWhen ?? null
                    }
                ],
                executor: {
                    connection,
                    kind: connections.get(connection)?.executorKinds[0],
                    config: example.config ?? { repo: 'acme/app', workflow: 'deploy.yml' }
                },
                mapping: example.mapping ?? {}
            }
        ],
        rules: example.rule
            ? [
                  {
                      id: 'recipe',
                      name: 'Recipe',
                      when: example.rule,
                      // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then` (03 §9)
                      then: { warn: ['deploy'] },
                      reason: 'Look first'
                  }
              ]
            : [],
        routing: example.route ? [{ id: 'recipe', when: example.route, channels: ['releases'] }] : []
    }
}

/** All that publishing says of the example. */
function published(example: Example) {
    const { errors, warnings } = checkConfig(documentOf(example), { ...CHECK_CONTEXT, connections })

    return [...errors, ...warnings].map(({ code, message }) => `${code} ${message}`)
}

function configOf(example: Example) {
    const { config, issues } = parseConfig(documentOf(example))

    if (!config) throw new Error(JSON.stringify(issues))

    return config
}

function releaseOf(change: Partial<ReleaseRecord> & { tag: string; raw: string }): ReleaseRecord {
    const [core = '', prerelease] = change.raw.split('-')
    const [major = 0, minor = 0, patch = 0] = core.split('.').map(Number)

    return {
        id: 'release-1',
        orgId: 'org-1',
        projectId: 'project-1',
        releaseTypeId: 'web',
        version: {
            raw: change.raw,
            scheme: 'semver',
            major,
            minor,
            patch,
            prerelease: prerelease ? prerelease.split('.') : [],
            build: []
        },
        versionSort: '',
        commitSha: '9f2c1ab4e'.padEnd(40, '0'),
        ref: 'refs/heads/main',
        url: null,
        status: 'ready',
        source: 'api',
        fields: { image: 'ghcr.io/acme/shop:2.3.0' },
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
        createdAt: NOW,
        updatedAt: NOW,
        rowVersion: 1,
        buildPending: false,
        buildAttempt: null,
        ...change
    }
}

// ── Conditions ─────────────────────────────────────────────────────────────────────────────────────

const change = {
    ...{ sha: 'a'.repeat(40), message: 'Fix', authorName: 'Alice', authorLogin: 'alice' },
    ...{ prNumber: null, prUrl: null, issueKeys: [], committedAt: null }
}

/** Two releases, in which every recipe holds of the one and not of the other. */
const SAMPLES = [
    {
        now: NOW,
        release: releaseOf({
            tag: 'mobile-v2.4.0',
            raw: '2.4.0',
            fields: { migration: 'breaking' },
            authors: [{ name: 'Release Bot', login: 'acme-bot', commits: 3 }],
            changes: Array.from({ length: 60 }, () => change),
            changesCount: 60,
            createdAt: new Date('2026-12-15T10:00:00Z')
        }),
        deploymentRuns: [] as DeploymentRun[],
        inputs: { strategy: 'canary' },
        event: { type: 'run.finished', status: 'failed', environment: { protected: true } }
    },
    {
        now: new Date('2026-12-21T02:00:00Z'),
        release: releaseOf({
            tag: 'v3.0.1-rc.1',
            raw: '3.0.1-rc.1',
            authors: [{ name: 'Alice', login: 'alice', commits: 1 }],
            changes: [change],
            changesCount: 1,
            createdAt: new Date('2026-12-20T02:00:00Z')
        }),
        // This one has been to staging.
        deploymentRuns: [
            {
                releaseId: 'release-1',
                environmentId: 'staging',
                actionId: 'deploy',
                releaseRevision: 1,
                number: 1,
                status: 'succeeded',
                finishedAt: NOW
            }
        ] as DeploymentRun[],
        inputs: { strategy: 'rolling' },
        event: { type: 'run.finished', status: 'succeeded', environment: null }
    }
]

function activationOf({ release, now, deploymentRuns, inputs, event }: (typeof SAMPLES)[number]) {
    const config = configOf({})
    const [environment] = config.environments
    const { unavailableReleaseFacts: _, ...facts } = runRuleContext({
        deploymentRuns,
        release,
        config,
        project: { id: 'project-1', slug: 'app', name: 'App' },
        environment: environment ?? null,
        calendar: {
            frozen: false,
            freezeReason: null,
            freezeEndsAt: null,
            withinBusinessHours: null,
            outsideHoursPolicy: null
        } as DispatchFacts['calendar'],
        now
    })

    return { ...facts, inputs, event, actor: { id: 'u1' }, action: { id: 'deploy' } }
}

const RECIPES: [section: string, column: string, context: ContextId, places: (keyof Example)[]][] = [
    ['In a rule, or for when a button is shown', 'To ask whether', 'rule.when', ['rule', 'visibleWhen']],
    ['For when an input is shown', 'To ask whether', 'input.visibleWhen', ['inputVisibleWhen']],
    ['In a route', 'To send', 'routing.when', ['route']]
]

describe.each(RECIPES)('recipes under "%s"', (section, column, context, places) => {
    const recipes = table('expressions.md', section).map(
        ({ cells }) => [cells[column] as string, cells.Write as string] as const
    )

    it.each(recipes)('%s: publishes, and holds of one sample only', (_to, source) => {
        for (const place of places) expect(published({ [place]: source })).toEqual([])

        const { program, issues } = compileCel(source, context)

        expect(issues).toEqual([])
        const results = SAMPLES.map((sample) => evaluateCel(program as never, activationOf(sample)))

        expect(results.map(({ error }) => error)).toEqual([undefined, undefined])
        expect(results.map(({ value }) => value).sort()).toEqual([false, true])
    })
})

it('names the facts that are not recorded yet, and publishing says so of them', () => {
    const said = prose.get('expressions.md#What is not recorded yet') ?? ''
    const facts = [...said.matchAll(/`release\.([\w.]+)`/g)].map(([, fact]) => fact as string)

    expect(facts.sort()).toEqual([...UNRECORDED_RELEASE_FACTS].sort())
    for (const rule of [...facts.map((fact) => `release.${fact} == null`), 'pathsChanged("**")']) {
        expect(published({ rule }).join(), rule).toContain('Grant does not record')
    }
})

// ── Templates ──────────────────────────────────────────────────────────────────────────────────────

/** What a run of the example's action is sent from. */
function factsOf(example: Example, release: ReleaseRecord): DispatchFacts {
    const document = documentOf(example)
    const config = configOf(example)
    const action = config.actions[0]
    const environment = config.environments[0]

    if (!action || !environment) throw new Error('The example has no action')

    return {
        run: { id: '0193d1f2-7a00-7000-8000-00000000c0de', number: 1 },
        snapshot: {
            document,
            config,
            action,
            environment,
            admission: {
                projectId: 'project-1',
                releaseId: release.id,
                actionId: action.id,
                environmentId: environment.id,
                configRevisionId: 'revision-1',
                releaseRevision: 1,
                inputs: { strategy: 'canary', percentage: 25, replicas: 3 },
                reason: null,
                approvalsRequired: 0,
                expiresAt: null,
                queuedAt: NOW,
                dispatchAt: NOW
            }
        },
        project: {
            id: 'project-1',
            orgId: 'org-1',
            slug: config.project.slug,
            name: 'App',
            publishedRevisionId: 'revision-1',
            revisionSeq: 1,
            archived: false
        },
        release,
        deploymentRuns: [],
        calendar: {
            frozen: false,
            freezeReason: null,
            freezeEndsAt: null,
            withinBusinessHours: null,
            outsideHoursPolicy: null
        } as DispatchFacts['calendar'],
        now: NOW,
        source: 'web',
        actor: { id: 'u1', name: 'Alice', email: 'alice@acme.test', orgRole: 'member', roles: ['deployer'] },
        approvers: [],
        attempt: 1,
        baseUrl: 'https://grant.acme.example'
    }
}

function requestOf(example: Example, release: ReleaseRecord) {
    expect(published(example)).toEqual([])
    const built = buildDispatchRequest(factsOf(example, release))

    if (!built.ok) throw new Error(built.message)

    return built.request('grant_run_secret')
}

// A whole number stays a bigint until a connector writes it (07 §11.5).
const shown = (value: unknown) =>
    typeof value === 'string' || typeof value === 'bigint' ? String(value) : JSON.stringify(value)

const TEMPLATE_RELEASE = releaseOf({
    tag: 'mobile-v1.4.2',
    raw: '1.4.2',
    authors: [
        { name: 'Alice', login: 'alice', commits: 2 },
        { name: 'Bob', login: 'bob', commits: 1 }
    ]
})

describe('template recipes', () => {
    it('render in a request as the page says', () => {
        const recipes = table('templates.md', 'In a request').map(({ cells }) => cells)
        const mapping = Object.fromEntries(recipes.map((cells, i) => [`r${i}`, cells.Write]))
        const request = requestOf({ connection: HTTP, config: { path: '/d' }, mapping }, TEMPLATE_RELEASE)
        const sent = (request.mapping as { value: Record<string, unknown> }).value

        expect(recipes.map(({ Write }, i) => [Write, shown(sent[`r${i}`])])).toEqual(
            recipes.map(({ Write, Gives }) => [Write, Gives])
        )
    })

    it('send a name with no value empty, and stop on one that is not there, as the page says', () => {
        const said = prose.get('templates.md#') ?? ''
        const mapping = { whole: '{{ run.reason }}', within: 'why: {{ run.reason }}' }
        const example = { connection: HTTP, config: { path: '/d' }, mapping }
        const sent = requestOf(example, TEMPLATE_RELEASE).mapping

        expect((sent as { value: unknown }).value).toEqual({ whole: null, within: 'why: ' })
        expect(said).toContain('with no value')

        // The release was given no migration.
        const absent = { ...example, mapping: { migration: '{{ release.fields.migration }}' } }

        expect(buildDispatchRequest(factsOf(absent, TEMPLATE_RELEASE))).toMatchObject({ ok: false })
    })

    it('keep a secret hidden', () => {
        for (const { cells } of table('templates.md', 'With a secret')) {
            const headers = { 'X-Example': cells.Write }
            const example = { connection: HTTP, config: { path: '/d', headers } }
            const config = requestOf(example, TEMPLATE_RELEASE).config as { headers: typeof headers }

            expect(String(config.headers['X-Example'])).toBe(cells.Gives)
        }
    })

    it('render in a card as the page says', () => {
        const run = { startedAt: new Date('2026-12-07T07:05:00Z') }

        for (const { cells } of table('templates.md', 'In a card')) {
            const release = releaseNamespace(TEMPLATE_RELEASE, configOf({}), [])
            const options = { context: 'card', target: 'text' } as const

            expect(render(cells.Write as string, { release, run }, options)).toEqual({ value: cells.Gives })
        }
    })
})

// ── Connector settings ─────────────────────────────────────────────────────────────────────────────

const json = (page: string, section: string, at = 0) =>
    JSON.parse(block(page, section, 'json', at)) as Record<string, unknown>

it('sends the GitHub example as its page says', async () => {
    const page = 'connectors/github.md'
    const settings = json(page, 'Action settings')
    const example = { config: settings, mapping: json(page, 'An example') }
    const request = requestOf(example, releaseOf({ tag: 'v1.4.2', raw: '1.4.2' }))
    // The inputs the page's workflow declares: GitHub refuses any other.
    const declared = [...block(page, 'The workflow', 'yaml').matchAll(/^ {12}([\w-]+): \{ type:/gm)]
    const github = await fakeGitHub({
        now: () => NOW,
        repos: {
            [settings.repo as string]: {
                installationId: 1,
                workflows: { [settings.workflow as string]: { inputs: declared.map(([, key]) => key ?? '') } }
            }
        }
    })
    const ctx = createTestContext({
        now: NOW,
        fakes: [github],
        connection: { kind: 'github', config: { apiUrl: github.url, clientId: github.clientId } },
        secrets: { PRIVATE_KEY: github.privateKeyPem }
    })

    await MODULES.get('github')?.create(ctx).executors?.['github.workflow_dispatch']?.dispatch(request)

    const sent = ctx.http.recorder.requests.find(({ url }) => url.endsWith('/dispatches'))
    const { ref, inputs } = JSON.parse(sent?.body ?? '{}') as { ref: string; inputs: Record<string, string> }
    const { grant_context, ...mapped } = inputs

    expect(grant_context).toContain(request.run.id)
    expect({ ref, inputs: mapped }).toEqual(json(page, 'An example', 1))
})

it('gives the steps of the GitHub example every input that is mapped', () => {
    const workflow = block('connectors/github.md', 'The workflow', 'yaml')
    const declared = [...workflow.matchAll(/^ {12}([\w-]+): \{ type:/gm)].map(([, key]) => key as string)
    const given = [...workflow.matchAll(/^ +(GRANT_INPUT_\w+): \$\{\{ inputs\.([\w-]+) \}\}$/gm)]

    expect(given.map(([, variable, key]) => `${variable} ${key}`)).toEqual(
        declared
            // Read from the event file, so that the token in it is not printed.
            .filter((key) => key !== 'grant_context')
            .map((key) => `GRANT_INPUT_${key.toUpperCase().replaceAll('-', '_')} ${key}`)
    )
})

it('sends the HTTP example as its page says', async () => {
    const page = 'connectors/http.md'
    const [requestLine = '', ...headers] = block(page, 'An example', 'http').trim().split('\n')
    const [method, url = ''] = requestLine.split(' ')
    const baseUrl = new URL(url).origin
    const example = {
        slug: 'shop-web',
        connection: HTTP,
        config: json(page, 'Action settings'),
        mapping: json(page, 'An example')
    }
    const request = requestOf(example, releaseOf({ tag: 'v2.3.0', raw: '2.3.0' }))
    const target = {
        url: baseUrl,
        fetch: async () => Response.json({ id: 'b-1', url: '/b/1', logs_url: '/b/1/log' }, { status: 202 })
    }
    const ctx = createTestContext({
        now: NOW,
        fakes: [target],
        connection: { kind: 'http', config: { baseUrl } },
        secrets: { API_TOKEN: 'token-1' }
    })

    await MODULES.get('http')?.create(ctx).executors?.['http.request']?.dispatch(request)

    const [sent] = ctx.http.recorder.requests

    expect([sent?.method, sent?.url]).toEqual([method, url])
    for (const header of headers) {
        const [name = '', value = ''] = header.split(': ')

        expect(sent?.headers[name.toLowerCase()]).toBe(value.replace('<API_TOKEN>', 'token-1'))
    }
    expect(JSON.parse(sent?.body ?? 'null')).toEqual(json(page, 'An example', 1))
})

it('has the schema at the address of the editor’s settings, and names the file the docs site holds', async () => {
    const page = 'index.md'
    const section = 'Editing with the JSON Schema'
    const [mapped] = json(page, section)['json.schemas'] as { url: string }[]
    const app = createApp({ version: 'test', baseUrl: BASE })
    const answer = await app.request(new URL(mapped?.url ?? '').pathname)

    expect(answer.status).toBe(200)
    expect(await answer.text()).toBe(projectConfigJsonSchemaText())
    // The docs build puts the file where the `$id` says, so the page’s link follows the schema’s version.
    expect(prose.get(`${page}#${section}`)).toContain(`](${new URL(PROJECT_CONFIG_SCHEMA_ID).pathname})`)
})

it('reads the settings of the older release route', () => {
    const body = json('older-release-route.md', 'Turn it on')

    expect(() => legacyReleaseSetting.parse({ secretName: LEGACY_SECRET_NAME, ...body })).not.toThrow()
})

it('runs the statements of a lost passkey against the tables there are', () => {
    const dir = mkdtempSync(join(tmpdir(), 'grant-docs-'))
    const path = join(dir, 'grant.db')

    try {
        // Applies the migrations.
        openSqlite(path).close()
        const database = new DatabaseSync(path)

        for (const at of [0, 1]) database.exec(block('passkeys.md', 'A lost passkey', 'sql', at))
        database.close()
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

// ── The call to try an action ──────────────────────────────────────────────────────────────────────

describe('what "Trying an action" says', () => {
    const page = 'index.md'
    const section = 'Trying an action'
    const said = () => prose.get(`${page}#${section}`) ?? ''

    beforeEach(async () => {
        await setUp()
        await startProviders()
    })
    afterEach(tearDown)

    it('of its call: a builder on a page of the dashboard is answered with the checks and the request', async () => {
        // The project `web`, the environment `staging` and the action `deploy` that the call names.
        const action = actionFor('http', await connect('http'))
        await publish({ action: { ...action, id: 'deploy', guards: {} } })
        const builder = person('member')
        await grant(builder, ['builder'])
        const app = appFor({
            dryRun: {
                store,
                roles: store,
                clock,
                baseUrl: BASE,
                privateAccess: { cidrs: [], hostnames: [] }
            }
        })
        const answers: Response[] = []
        // What a same-origin `fetch` sends from a page of the dashboard: the browser adds the rest itself.
        const fetch = async (path: string, init: RequestInit) => {
            const response = await app.request(`${BASE}${path}`, {
                ...init,
                headers: {
                    ...(init.headers as Record<string, string>),
                    origin: BASE,
                    'sec-fetch-site': 'same-origin',
                    'sec-fetch-mode': 'cors',
                    'sec-fetch-dest': 'empty',
                    cookie: `__Host-grant_session=${builder}`
                }
            })

            answers.push(response.clone())
            return response
        }

        // The block as the page has it, so that its path and body are what is tried.
        await runInNewContext(`(async () => {\n${block(page, section, 'js')}})()`, { fetch })

        expect(answers).toHaveLength(1)
        expect(answers[0]?.status).toBe(200)
        const answer = dryRun.parse(await answers[0]?.json())

        expect(answer.checks.find(({ check }) => check === 'availability')?.outcome).toBe('passes')
        expect(answer.checks.find(({ check }) => check === 'request')?.outcome).toBe('passes')
        expect(answer.request).toMatchObject({
            method: 'POST',
            url: `${HTTP_URL}/deploy`,
            headers: { authorization: `Bearer ${MASK}` },
            body: expect.stringContaining('v1.2.3')
        })
        expect(answer.secrets).toEqual([{ name: 'API_TOKEN', set: false }])
        expect(said()).toContain(`\`${MASK}\``)
    })

    it('of the outcomes of a check: every one there is, and no other', () => {
        // The items that begin with a name in code, as "- `warns` and `recommends`: …" does.
        const listed = [...said().matchAll(/- ((?:`\w+`(?: and )?)+):/g)].flatMap(([, names]) =>
            (names as string).split(' and ').map((name) => name.slice(1, -1))
        )

        expect(listed.sort()).toEqual([...dryRun.shape.checks.element.shape.outcome.options].sort())
    })
})
