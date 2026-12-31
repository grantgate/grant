// SPDX-License-Identifier: Apache-2.0
// Executor settings in the publish checks (03 §15.5, D-11.12), with stand-ins for the connectors' checks:
// core knows no connector.

import { configIssue, type ExecutorKind, parseConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { checkConfig, DEFAULT_GUARDRAILS, preparePublish } from './config-check.ts'
import { executorIssues } from './executor-check.ts'
import type { ExecutorFinding, ExecutorInput } from './ports.ts'

const GITHUB = '0193f2c4-0000-7000-8000-00000000c0de'
const HTTP = '0193f2c4-0000-7000-8000-0000000000aa'
const connections = new Map([
    [
        GITHUB,
        { kind: 'github', capabilities: ['scm', 'executor'], executorKinds: ['github.workflow_dispatch'] }
    ],
    [HTTP, { kind: 'http', capabilities: ['executor'], executorKinds: ['http.request'] }]
])

/** A GitHub button and an HTTP one, on a project with one GitHub source. */
function documentOf(change: (document: Record<string, any>) => void = () => {}) {
    const document: Record<string, any> = {
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web' },
        sources: [{ id: 'repo', connection: GITHUB, kind: 'github', repo: 'acme/web', defaultBranch: 'dev' }],
        environments: [{ id: 'staging', name: 'Staging' }],
        releaseTypes: [
            {
                id: 'web',
                name: 'Web',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } }
            }
        ],
        secrets: [{ name: 'TOKEN' }],
        actions: [
            {
                id: 'deploy',
                label: 'Deploy',
                availability: { releaseTypes: ['web'], environments: ['staging'] },
                executor: {
                    connection: GITHUB,
                    kind: 'github.workflow_dispatch',
                    config: { workflow: 'deploy.yml' }
                },
                mapping: { tag: '{{ release.tag }}' }
            },
            {
                id: 'hook',
                label: 'Hook',
                availability: { releaseTypes: ['web'], environments: ['staging'] },
                executor: { connection: HTTP, kind: 'http.request', config: { path: '/hook' } }
            }
        ]
    }

    change(document)
    return document
}

type Stand = (input: ExecutorInput) => ExecutorFinding[]

function check(
    document: unknown,
    stands: Partial<Record<ExecutorKind, Stand>> = {},
    more: { requireBound?: boolean; transfer?: boolean } = {}
) {
    const asked: Partial<Record<ExecutorKind, ExecutorInput>> = {}
    const executorChecks = new Map(
        (['github.workflow_dispatch', 'http.request'] as const).map((kind) => [
            kind,
            (input: ExecutorInput) => {
                asked[kind] = input
                return stands[kind]?.(input) ?? []
            }
        ])
    )
    const found = checkConfig(document, {
        connections,
        guardrails: DEFAULT_GUARDRAILS,
        executorChecks,
        ...more
    })
    const said = (issues: typeof found.errors) =>
        issues
            .filter((issue) => !issue.code.startsWith('CFG-7'))
            .map((issue) => `${issue.code} ${issue.path}`)

    return { ...found, asked, said: said(found.errors), warned: said(found.warnings) }
}

const finding = (path: string | undefined, code = 'executor.test.wrong'): ExecutorFinding => ({
    code,
    severity: 'error',
    message: 'Wrong. Put it right.',
    ...(path && { path })
})
const github = (change: object) =>
    documentOf((document) => {
        Object.assign(document.actions[0].executor.config, change)
    })

describe('executor settings in the checks', () => {
    it('points a finding about an entry of a list at that entry, named by its id', () => {
        const { errors } = check(github({ items: [{ id: 'login' }, { id: 'note' }] }), {
            'github.workflow_dispatch': () => [finding('config.items.1.text')]
        })

        expect(errors.map(({ path, pointer }) => [path, pointer])).toEqual([
            [
                'actions[deploy].executor.config.items[note].text',
                ['actions', 0, 'executor', 'config', 'items', 1, 'text']
            ]
        ])
    })

    it('asks about each action with what Grant will run it with', () => {
        const { asked, said } = check(documentOf())

        expect(said).toEqual([])
        expect(asked['github.workflow_dispatch']).toEqual({
            config: { workflow: 'deploy.yml', repo: 'acme/web', ref: 'dev' },
            mappingKeys: ['tag'],
            resultMode: 'provider_status'
        })
        expect(asked['http.request']).toEqual({
            config: { path: '/hook' },
            mappingKeys: [],
            resultMode: 'callback'
        })
    })

    it('gives a repository and a branch only where a source has them to give (03 §8.4)', () => {
        const config = (document: unknown) => check(document).asked['github.workflow_dispatch']?.config

        expect(config(github({ repo: 'Acme/Web' }))).toMatchObject({ repo: 'Acme/Web', ref: 'dev' })
        expect(config(github({ ref: 'release' }))).toMatchObject({ ref: 'release' })
        // What is written stays, whatever it is: the connector says if it will not do.
        expect(config(github({ repo: null, ref: 7 }))).toMatchObject({ repo: null, ref: 7 })
        expect(
            config(
                documentOf((document) => {
                    document.sources = []
                })
            )
        ).toEqual({ workflow: 'deploy.yml' })
    })

    // The run reads the repository’s default branch then (03 §4), so nothing stands in for it here.
    it('leaves the branch out where no source names one for the repository', () => {
        const config = (document: unknown) => check(document).asked['github.workflow_dispatch']?.config
        const unnamed = documentOf((document) => {
            delete document.sources[0].defaultBranch
        })

        expect(config(unnamed)).not.toHaveProperty('ref')

        for (const repo of ['acme/other', '${OTHER_REPO}', 'acme/{{ project.slug }}', null]) {
            expect(config(github({ repo }))).not.toHaveProperty('ref')
        }
    })

    it('puts each finding at its field, under its own code and as severe as the connector says', () => {
        const found = check(github({ ref: 'main' }), {
            'github.workflow_dispatch': () => [
                finding('config.ref', 'executor.github.ref_required'),
                finding('mapping', 'executor.github.input_name_collision'),
                { ...finding('config.ref', 'executor.github.ref_is_tag'), severity: 'warning' }
            ],
            'http.request': () => [finding(undefined)]
        })

        expect(found.said).toEqual([
            'executor.github.ref_required actions[deploy].executor.config.ref',
            'executor.github.input_name_collision actions[deploy].mapping',
            'executor.test.wrong actions[hook].executor'
        ])
        expect(found.warned).toEqual(['executor.github.ref_is_tag actions[deploy].executor.config.ref'])
        expect(found.errors[0]).toMatchObject({
            message: 'Wrong. Put it right.',
            severity: 'error',
            pointer: ['actions', 0, 'executor', 'config', 'ref']
        })
    })

    it('keeps from a connector what the document checks already refused', () => {
        const found = check(
            documentOf((document) => {
                document.actions[0].result = { mode: 'manual' }
                document.actions[1].result = { mode: 'provider_status' }
                document.actions[0].mapping = { grant_context: 'x', 'a b': 'y', tag: 'z' }
            })
        )

        expect(found.said).toEqual([
            'CFG-501 actions[deploy].mapping.grant_context',
            'CFG-501 actions[deploy].mapping.a b',
            'CFG-500 actions[hook].result.mode'
        ])
        expect(found.asked['github.workflow_dispatch']).toMatchObject({ mappingKeys: ['tag'] })
        expect(found.asked['http.request']?.resultMode).toBeUndefined()
    })

    it('does not say twice that a field is wrong', () => {
        const found = check(
            documentOf((document) => {
                document.actions[1].executor.config = {
                    path: '/{{ secrets.TOKEN }}',
                    links: [{ label: '{{ secrets.TOKEN }}', pointer: '/u' }]
                }
                document.actions[0].mapping = Object.fromEntries(
                    Array.from({ length: 25 }, (_, i) => [`k${i}`, 'x'])
                )
            }),
            {
                'github.workflow_dispatch': () => [finding('mapping')],
                // What a connector says of a field, or of a list with the refused text in it.
                'http.request': () => [finding('config.path'), finding('config.links')]
            }
        )

        expect(found.said).toEqual([
            'CFG-402 actions[deploy].mapping',
            'TPL-120 actions[hook].executor.config.path',
            'TPL-120 actions[hook].executor.config.links[0].label'
        ])
    })

    it('leaves a value still to be bound to the check that asks for it', () => {
        const unbound = documentOf((document) => {
            document.sources[0].repo = '${REPO}'
        })
        const stands = { 'github.workflow_dispatch': () => [finding('config.repo'), finding('config.ref')] }

        // Importing: the repository is not chosen yet, and everything else is still checked.
        expect(check(unbound, stands, { requireBound: false }).said).toEqual([
            'executor.test.wrong sources[repo].defaultBranch'
        ])
        expect(check(unbound, stands).said).toEqual([
            'CFG-604 sources[repo].repo',
            'executor.test.wrong sources[repo].defaultBranch'
        ])
    })

    it('leaves a setting that holds a value still to be bound to publish, on an import', () => {
        const unbound = documentOf((document) => {
            document.actions[1].executor.config = {
                path: '${DEPLOY_PATH}',
                auth: { type: 'bearer', secret: '${API_SECRET}' },
                runRef: { pointer: '${RUN_POINTER}' },
                links: [{ label: 'Logs', pointer: ' ${LOGS_POINTER} ' }],
                success: { statusCodes: ['${CODE}'] },
                method: 'FETCH'
            }
        })
        const fields = ['path', 'auth', 'runRef', 'links', 'success', 'method']
        const stands = {
            'http.request': () => [
                ...fields.map((field) => finding(`config.${field}`)),
                // Of the config as a whole, such as a result mode the kind lacks: no value is in question.
                finding('config', 'executor.test.mode')
            ]
        }

        expect(check(unbound, stands, { requireBound: false, transfer: true })).toMatchObject({
            said: [],
            warned: [
                'executor.test.wrong actions[hook].executor.config.method',
                'executor.test.mode actions[hook].executor.config'
            ]
        })
        // Publishing has the values, or refuses the placeholders: it hears all of it.
        expect(check(unbound, stands).said).toEqual(
            expect.arrayContaining(
                fields.slice(1).map((field) => `executor.test.wrong actions[hook].executor.config.${field}`)
            )
        )
    })

    it('refuses a template where a source names the branch: nothing renders it', () => {
        const templated = documentOf((document) => {
            document.sources[0].defaultBranch = 'release/{{ release.version.major }}'
            document.actions.push({ ...document.actions[0], id: 'again', label: 'Again' })
        })
        const found = check(templated)

        expect(found.said).toEqual(['CFG-502 sources[repo].defaultBranch'])
        expect(found.errors[0]?.message).toContain('cannot be a template')
        expect(found.errors[0]?.words).toEqual({ id: 'CFG-502.templated_branch' })
        // Not handed on as a branch, so a connector does not speak of it again.
        expect(found.asked['github.workflow_dispatch']?.config).not.toHaveProperty('ref')
        expect(check(templated, {}, { requireBound: false, transfer: true }).warned).toEqual(found.said)
        // Core's own word: it needs no connector to say it.
        expect(
            checkConfig(templated, { connections, guardrails: DEFAULT_GUARDRAILS }).errors.map(
                (issue) => `${issue.code} ${issue.path}`
            )
        ).toEqual(found.said)
    })

    it('says nothing of a source’s branch that no action takes', () => {
        const own = documentOf((document) => {
            document.sources[0].defaultBranch = '{{ project.slug }}'
            document.actions[0].executor.config.ref = 'main'
        })

        expect(check(own).said).toEqual([])
    })

    it('puts what is wrong with a value a source gave at the source, once', () => {
        const twice = documentOf((document) => {
            document.actions.push({ ...document.actions[0], id: 'again' })
        })
        const stands = {
            'github.workflow_dispatch': () => [
                finding('config.repo', 'executor.test.repo'),
                finding('config.ref', 'executor.test.ref')
            ]
        }

        expect(check(twice, stands).said).toEqual([
            'executor.test.repo sources[repo].repo',
            'executor.test.ref sources[repo].defaultBranch'
        ])
        expect(check(github({ repo: 'acme/web', ref: 'main' }), stands).said).toEqual([
            'executor.test.repo actions[deploy].executor.config.repo',
            'executor.test.ref actions[deploy].executor.config.ref'
        ])
    })

    it('reads what the document checks found once, however much is then asked about it', () => {
        const { config } = parseConfig(documentOf())
        const keys = Array.from({ length: 1000 }, (_, i) => `broken key ${i}`)

        if (!config?.actions[0]) throw new Error('The test document does not parse')

        config.actions[0].mapping = Object.fromEntries(keys.map((key) => [key, 'x']))
        let reads = 0
        const found = keys.map((key) => {
            const issue = configIssue(config, 'CFG-501', ['actions', 0, 'mapping', key], 'Not an input name')

            return Object.defineProperty({ ...issue }, 'pointer', {
                get: () => {
                    reads += 1
                    return issue.pointer
                }
            })
        })
        // A connector with as much to say: each finding is looked up, as each key is.
        const findings = keys.map(() => finding('mapping'))

        executorIssues(config, new Map([['github.workflow_dispatch', () => findings]]), found)

        // Counted, not timed: a search through the errors for each key would read a million.
        expect(reads).toBeLessThanOrEqual(2 * keys.length)
    })

    it('answers a check that throws with an issue that holds nothing it said', () => {
        const found = check(documentOf(), {
            'http.request': () => {
                throw new Error('sentinel: the settings were { token: "hunter2" }')
            }
        })

        expect(found.said).toEqual(['CFG-502 actions[hook].executor.config'])
        expect(found.errors[0]?.message).toMatch(/could not be checked/)
        expect(found.errors[0]?.words).toEqual({
            id: 'CFG-502.unchecked',
            params: { kind: 'http.request' }
        })
        expect(JSON.stringify(found.errors)).not.toMatch(/sentinel|hunter2/)
    })

    it('keeps what a connector names its finding by', () => {
        const words = { id: 'executor.http.get_has_no_body' }
        const found = check(documentOf(), {
            'http.request': () => [{ ...finding('config.path'), words }]
        })

        expect(found.errors[0]?.words).toEqual(words)
    })

    it('asks nothing of a kind without a check, or when none is given', () => {
        const manual = documentOf((document) => {
            document.actions = [
                {
                    ...document.actions[1],
                    executor: { kind: 'manual.checklist', config: { anything: 1 } },
                    result: { mode: 'manual' }
                }
            ]
        })

        expect(check(manual).said).toEqual([])
        expect(checkConfig(documentOf(), { connections, guardrails: DEFAULT_GUARDRAILS }).errors).toEqual([])
    })
})

describe('where a secret may stand (D-18)', () => {
    const http = (config: object, mapping: object = {}) =>
        check(
            documentOf((document) => {
                document.actions[1].executor.config = config
                document.actions[1].mapping = mapping
            })
        ).said
    const secret = '{{ secrets.TOKEN }}'

    it('is in an HTTP request’s headers and auth', () => {
        expect(
            http({ headers: { 'X-Key': secret }, auth: { type: 'bearer', secret, username: secret } })
        ).toEqual([])
    })

    it.each([
        [{ path: `/a/${secret}` }, 'executor.config.path'],
        [{ links: [{ label: secret, pointer: '/u' }] }, 'executor.config.links[0].label'],
        [{ runRef: { pointer: `/${secret}` } }, 'executor.config.runRef.pointer'],
        [{ anything: secret }, 'executor.config.anything'],
        // Of auth, only the secret and the user name are read as secrets (11 §18.3).
        [{ auth: { type: secret } }, 'executor.config.auth.type'],
        [
            { auth: { type: 'header', name: secret, secret: '{{ secrets.TOKEN }}' } },
            'executor.config.auth.name'
        ],
        [
            { auth: { type: 'bearer', secret: '{{ secrets.TOKEN }}', note: secret } },
            'executor.config.auth.note'
        ],
        [{ auth: secret }, 'executor.config.auth']
    ])('is nowhere else in its settings: %j', (config, at) => {
        expect(http(config)).toEqual([`TPL-120 actions[hook].${at}`])
    })

    it('is not in a body, nor in any GitHub setting', () => {
        expect(http({}, { token: secret })).toEqual(['TPL-120 actions[hook].mapping.token'])
        expect(check(github({ headers: { 'X-Key': secret } })).said).toEqual([
            'TPL-120 actions[deploy].executor.config.headers'
        ])
    })
})

// A token and a header's name can be pasted into each other's place, and issues are shown and passed on.
describe('an issue about one header', () => {
    const document = documentOf((document) => {
        document.actions[1].executor.config = {
            headers: { 'X-Ok': '1', ghp_sentinel: '{{ release.tag | nope }}', ghp_sentinel_2: '${LATER}' }
        }
    })

    it('says which by its place and the length of its name, in its path, pointer and message', () => {
        const { errors, warnings, said } = check(document)

        expect(said).toEqual([
            'CFG-604 actions[hook].executor.config.headers',
            'TPL-103 actions[hook].executor.config.headers'
        ])
        expect(errors.map((issue) => issue.pointer)).toEqual(
            Array(2).fill(['actions', 1, 'executor', 'config', 'headers'])
        )
        expect(errors.map((issue) => issue.message.split(':')[0])).toEqual([
            'Header 3 of headers (a name of 14 characters)',
            'Header 2 of headers (a name of 12 characters)'
        ])
        expect(JSON.stringify([errors, warnings])).not.toContain('sentinel')
    })
})

// A run renders a path as a URL path (07 §11.6), so publishing judges it as one.
describe('an HTTP path', () => {
    const stands = { 'http.request': () => [finding('config.path')] }
    const hook = (path: string) =>
        documentOf((document) => {
            document.actions[1].executor.config = { path }
        })

    it.each(['deploys', '{{ release.tag }}/deploys', '//other.acme.test/x', '/a#b', '/a\\b'])(
        'is refused as %j at publish, and only warned of on a transfer',
        (path) => {
            const said = 'TPL-131 actions[hook].executor.config.path'

            // What a connector says of it is left out, in both, as of a held secret.
            expect(check(hook(path), stands).said).toEqual([said])

            const moved = check(hook(path), stands, { requireBound: false, transfer: true })

            expect(moved.said).toEqual([])
            expect(moved.warned).toEqual([said])
        }
    )

    it('is taken when it begins with a / of its own, and no other setting is judged as one', () => {
        expect(check(hook('/deploys/{{ release.tag }}')).said).toEqual([])
        expect(check(github({ path: 'deploys' })).said).toEqual([])
    })
})

// A transfer repairs, a publish refuses: an import only makes a draft, which can hold mistakes.
describe('a document being exported or imported', () => {
    const secret = '{{ secrets.TOKEN }}'
    const moving = { requireBound: false, transfer: true }

    it('only warns of what a connector finds', () => {
        const moved = check(
            github({ ref: 'main' }),
            {
                'github.workflow_dispatch': () => [finding('config.ref')],
                'http.request': () => {
                    throw new Error('boom')
                }
            },
            moving
        )

        expect(moved.said).toEqual([])
        expect(moved.warned).toEqual([
            'executor.test.wrong actions[deploy].executor.config.ref',
            'CFG-502 actions[hook].executor.config'
        ])
        expect(moved.warnings.every((issue) => issue.severity === 'warning')).toBe(true)
    })

    it('only warns of a secret where a request could hold one before, and refuses any other', () => {
        const document = documentOf((document) => {
            document.actions[0].executor.config.ref = secret
            document.actions[1].executor.config = {
                path: `/a/${secret}`,
                anything: secret,
                auth: { type: 'header', name: secret, secret }
            }
            document.actions[1].mapping = { token: secret }
        })
        const stands = { 'http.request': () => [finding('config.path')] }
        const moved = check(document, stands, moving)

        expect(moved.said).toEqual([
            'TPL-120 actions[deploy].executor.config.ref',
            'TPL-120 actions[hook].mapping.token'
        ])
        // The connector's word on the path is left out, as in a publish: it is said.
        expect(moved.warned).toEqual([
            'TPL-120 actions[hook].executor.config.path',
            'TPL-120 actions[hook].executor.config.anything',
            'TPL-120 actions[hook].executor.config.auth.name'
        ])
        expect(check(document, stands).said).toHaveLength(5)
    })

    it('is never how publishing reads it', () => {
        const published = preparePublish(documentOf(), undefined, {
            connections,
            guardrails: DEFAULT_GUARDRAILS,
            requireApprovalForProtectedScope: true,
            executorChecks: new Map([['http.request', () => [finding('config.path')]]]),
            transfer: true
        })

        expect(published).toMatchObject({ ok: false, errors: [{ code: 'executor.test.wrong' }] })
    })
})
