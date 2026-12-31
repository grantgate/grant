// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { documentHash } from './canonical.ts'
import { EXAMPLES, minimal } from './examples.fixtures.ts'
import { inputKey } from './index.ts'
import { parseConfig } from './parse.ts'
import { MAX_RUN_APPROVALS, projectConfigSchema } from './schema.ts'

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))
type Doc = Record<string, any>

/** Parse a copy of the minimal example after `edit` changes it. */
const parseWith = (edit: (doc: Doc) => void) => {
    const doc = clone(minimal) as Doc
    edit(doc)
    return parseConfig(doc)
}
const first = (edit: (doc: Doc) => void) => {
    const [issue] = parseWith(edit).issues
    return issue && { code: issue.code, path: issue.path }
}

describe('parseConfig', () => {
    it.each(Object.entries(EXAMPLES))('accepts the %s example from 03 §23', (_, doc) => {
        expect(parseConfig(doc).issues).toEqual([])
    })

    // A header's name may be a token pasted where it belongs, and these are shown to whoever checks.
    it('names no header in what it refuses a document for', () => {
        const { issues } = parseWith((doc) => {
            doc.actions[0].executor.config.headers = { Accept: 'x', 'sk-acme-0123456789': Infinity }
        })

        expect(issues).toEqual([
            {
                code: 'CFG-103',
                severity: 'error',
                path: 'actions[deploy].executor.config.headers',
                pointer: ['actions', 0, 'executor', 'config', 'headers'],
                message: expect.stringMatching(
                    /^Header 2 of headers \(a name of 18 characters\): Use a finite/
                ),
                words: {
                    message: [
                        { id: 'config.header_at', params: { at: 2, length: 18 } },
                        { id: 'CFG-103.number' }
                    ]
                }
            }
        ])
    })

    it.each([NaN, Infinity, -Infinity])(
        'refuses non-finite numbers in free-form executor config: %s',
        (value) => {
            const result = parseWith((doc) => {
                doc.actions[0].executor.config.values = [{ threshold: value }]
            })
            expect(result.config).toBeUndefined()
            expect(result.issues).toMatchObject([
                { code: 'CFG-103', pointer: ['actions', 0, 'executor', 'config', 'values', 0, 'threshold'] }
            ])
        }
    )

    it('uses the same quorum ceiling for actions and environments', () => {
        const withQuorum = (required: number) =>
            parseWith((doc) => {
                doc.actions[0].guards = { ...doc.actions[0].guards, approvals: { required } }
                doc.environments[0].policies = { ...doc.environments[0].policies, approvals: { required } }
            })
        expect(withQuorum(MAX_RUN_APPROVALS).issues).toEqual([])
        expect(withQuorum(MAX_RUN_APPROVALS + 1).issues.map(({ pointer }) => pointer)).toEqual(
            expect.arrayContaining([
                ['actions', 0, 'guards', 'approvals', 'required'],
                ['environments', 0, 'policies', 'approvals', 'required']
            ])
        )
    })

    it('fills every default, including those that depend on other values', () => {
        const { config } = parseConfig(EXAMPLES.web)
        const [staging, production] = config?.environments ?? []
        const deploy = config?.actions[0]

        expect(staging).toMatchObject({ order: 0, color: 'amber', protected: false })
        expect(staging?.policies).toMatchObject({
            approvals: { required: 0, preventSelfApproval: true, expiresAfter: '24h' },
            stepUp: false
        })
        expect(production?.policies).toMatchObject({
            approvals: { required: 1, expiresAfter: '8h' },
            stepUp: true
        })
        expect(deploy).toMatchObject({
            order: 0,
            description: '',
            rerun: 'after_failure',
            lock: { scope: 'environment', group: 'deploy' },
            guards: {
                run: { roles: ['deployer', 'project_admin'], users: [], groups: [] },
                freeze: 'break_glass'
            },
            availability: { releaseStatuses: ['ready'], visibleWhen: null }
        })
        expect(config?.releaseTypes[0]?.enrich).toMatchObject({ commits: true, maxCommits: 250 })
        expect(parseConfig(minimal).config?.environments[0]).toMatchObject({
            color: 'cyan',
            policies: { approvals: { required: 0 } }
        })
    })

    // Left out it reads as true, and is written nowhere: a published document and its hash stay as they were.
    it('writes into no action whether it deploys', () => {
        const actions = (doc: Doc) => parseWith((each) => Object.assign(each, doc)).config?.actions ?? []
        for (const each of actions({})) expect(each).not.toHaveProperty('deploys')

        const [first] = clone(minimal).actions as object[]
        expect(actions({ actions: [{ ...first, deploys: false }] })[0]?.deploys).toBe(false)
    })

    it('gives environments that name no colour one by their place in the line', () => {
        const { config } = parseWith((doc) => {
            doc.environments = ['dev', 'staging', 'production', 'dr'].map((id) => ({ id, name: id }))
        })

        expect(config?.environments.map((env) => env.color)).toEqual(['cyan', 'yellow', 'orange', 'orange'])
    })

    it('leaves what was published with the earlier default colours as it was, hash and all', async () => {
        // A revision is stored with its defaults filled in, so it names the colours it was published with.
        const { config } = parseWith((doc) => {
            doc.environments = ['teal', 'amber', 'orange'].map((color, at) => ({
                id: `env-${at}`,
                name: color,
                color
            }))
        })
        const read = parseConfig(JSON.parse(JSON.stringify(config))).config

        expect(read?.environments.map((env) => env.color)).toEqual(['teal', 'amber', 'orange'])
        expect(await documentHash(read)).toBe(await documentHash(config))
    })

    it('accepts 24:00 as the exclusive end of a business-hours interval', () => {
        const { config, issues } = parseWith((doc) => {
            doc.environments[0].policies = { businessHours: { days: { mon: [['00:00', '24:00']] } } }
        })
        expect(issues).toEqual([])
        expect(config?.environments[0]?.policies.businessHours?.days.mon).toEqual([['00:00', '24:00']])
    })

    it.each([
        ['24:00', '23:59', '24:00 is only an end time'],
        ['00:00', '24:01', '24:00 to end at midnight'],
        ['18:00', '00:00', '`from` must be before `to`'],
        ['18:00', '18:00', '`from` must be before `to`']
    ])('rejects invalid business-hours interval %s–%s', (from, to, guidance) => {
        const { config, issues } = parseWith((doc) => {
            doc.environments[0].policies = { businessHours: { days: { mon: [[from, to]] } } }
        })
        expect(config).toBeUndefined()
        expect(issues[0]).toMatchObject({ code: 'CFG-103', message: expect.stringContaining(guidance) })
    })

    it('trims strings and lower-cases emails', () => {
        const { config } = parseWith((doc) => {
            doc.project.name = '  Docs site  '
            doc.actions[0].guards = { run: { users: ['Alice@Example.COM'] } }
        })
        expect(config?.project.name).toBe('Docs site')
        expect(config?.actions[0]?.guards.run.users).toEqual(['alice@example.com'])
    })

    it('accepts JSON text and reports text that is not JSON', () => {
        expect(parseConfig(JSON.stringify(minimal)).issues).toEqual([])
        expect(parseConfig('{"schemaVersion": 1,').issues[0]?.code).toBe('CFG-100')
        expect(parseConfig('[]').issues[0]?.code).toBe('CFG-100')
        expect(parseConfig(null).issues[0]?.code).toBe('CFG-100')
    })

    it.each([
        ['unknown field', (d: Doc) => (d.actions[0].lable = 'x'), 'CFG-101', 'actions[deploy].lable'],
        ['missing field', (d: Doc) => delete d.actions[0].executor, 'CFG-102', 'actions[deploy].executor'],
        ['empty label', (d: Doc) => (d.project.name = '   '), 'CFG-102', 'project.name'],
        ['wrong type', (d: Doc) => (d.actions[0].order = '1'), 'CFG-103', 'actions[deploy].order'],
        [
            'invalid id',
            (d: Doc) => (d.environments[0].id = 'Production'),
            'CFG-104',
            'environments[Production].id'
        ],
        [
            'duplicate id',
            (d: Doc) => d.environments.push({ id: 'production', name: 'Again' }),
            'CFG-105',
            'environments[production]'
        ],
        ['unknown enum', (d: Doc) => (d.actions[0].style = 'green'), 'CFG-106', 'actions[deploy].style'],
        [
            'unknown discriminator',
            (d: Doc) => (d.environments[0].health = { kind: 'tcp' }),
            'CFG-106',
            'environments[production].health.kind'
        ],
        ['newer schema', (d: Doc) => (d.schemaVersion = 2), 'CFG-107', 'schemaVersion'],
        [
            'bad duration',
            (d: Doc) => (d.actions[0].result = { timeout: '2 hours' }),
            'CFG-108',
            'actions[deploy].result.timeout'
        ],
        [
            'duration out of range',
            (d: Doc) => (d.actions[0].result = { timeout: '30s' }),
            'CFG-108',
            'actions[deploy].result.timeout'
        ],
        [
            'bad cron',
            (d: Doc) =>
                (d.environments[0].policies = {
                    freeze: [{ id: 'f', cron: '0 18 * * FRI *', duration: '1h', reason: 'x' }]
                }),
            'CFG-109',
            'environments[production].policies.freeze[f].cron'
        ],
        ['offset time zone', (d: Doc) => (d.project.timezone = 'GMT+7'), 'CFG-110', 'project.timezone'],
        [
            'unknown time zone',
            (d: Doc) => (d.project.timezone = 'Mars/Olympus'),
            'CFG-110',
            'project.timezone'
        ],
        ['hex color', (d: Doc) => (d.project.color = '#ff0000'), 'CFG-111', 'project.color'],
        ['bad icon', (d: Doc) => (d.actions[0].icon = 'Rocket Ship'), 'CFG-112', 'actions[deploy].icon'],
        ['long label', (d: Doc) => (d.actions[0].label = 'x'.repeat(61)), 'CFG-113', 'actions[deploy].label'],
        [
            'reserved input',
            (d: Doc) => (d.actions[0].inputs = [{ key: 'grant_context', label: 'x', type: 'text' }]),
            'CFG-114',
            'actions[deploy].inputs[grant_context].key'
        ],
        ['reserved slug', (d: Doc) => (d.environments[0].id = 'all'), 'CFG-114', 'environments[all].id'],
        [
            'prototype key',
            (d: Doc) => (d.actions[0].mapping = JSON.parse('{"__proto__": "x"}')),
            'CFG-114',
            'actions[deploy].mapping.__proto__'
        ],
        [
            'too many actions',
            (d: Doc) =>
                (d.actions = Array.from({ length: 51 }, (_, i) => ({ ...d.actions[0], id: `a${i}` }))),
            'CFG-400',
            'actions'
        ],
        [
            'too many environments',
            (d: Doc) => (d.environments = Array.from({ length: 21 }, (_, i) => ({ id: `e${i}`, name: 'E' }))),
            'CFG-404',
            'environments'
        ],
        ['control characters', (d: Doc) => (d.project.name = 'a\u0000b'), 'CFG-103', 'project.name'],
        [
            'line break in label',
            (d: Doc) => (d.actions[0].label = 'a\nb'),
            'CFG-103',
            'actions[deploy].label'
        ],
        [
            'rule without outcome',
            (d: Doc) => (d.rules = [{ id: 'r', name: 'R', when: 'true', then: {}, reason: 'x' }]),
            'CFG-102',
            'rules[r].then'
        ],
        [
            'ci_run without workflow',
            (d: Doc) => (d.releaseTypes[0].detection.sources = [{ kind: 'ci_run', source: 'repo' }]),
            'CFG-102',
            'releaseTypes[site].detection.sources[0].workflow'
        ],
        [
            'version pattern without a major or value group',
            (d: Doc) => (d.releaseTypes[0].version = { scheme: 'regex', pattern: 'build-(\\d+)' }),
            'CFG-103',
            'releaseTypes[site].version.pattern'
        ],
        [
            'calver format that cannot be read',
            (d: Doc) => (d.releaseTypes[0].version = { scheme: 'calver', calverFormat: 'MINORMICRO' }),
            'CFG-103',
            'releaseTypes[site].version.calverFormat'
        ],
        [
            'enum field without options',
            (d: Doc) => (d.releaseTypes[0].fields = [{ key: 'k', label: 'K', type: 'enum' }]),
            'CFG-102',
            'releaseTypes[site].fields[k].options'
        ],
        [
            'freeze date too long',
            (d: Doc) =>
                (d.environments[0].policies = {
                    freezeDates: [
                        {
                            id: 'x',
                            start: '2027-04-01T00:00:00+07:00',
                            end: '2027-06-01T00:00:00+07:00',
                            reason: 'x'
                        }
                    ]
                }),
            'CFG-103',
            'environments[production].policies.freezeDates[x].end'
        ],
        [
            'http health without https',
            (d: Doc) => (d.environments[0].health = { kind: 'http', url: 'http://x.example' }),
            'CFG-103',
            'environments[production].health.url'
        ]
    ])('%s → %s', (_, edit, code, path) => {
        expect(first(edit)).toEqual({ code, path })
    })

    it('reports every unknown key, not only the first', () => {
        const { issues } = parseWith((doc) => Object.assign(doc.project, { a: 1, b: 2 }))
        expect(issues.map((issue) => issue.path)).toEqual(['project.a', 'project.b'])
    })

    it('refuses documents over 256 KB', () => {
        expect(parseWith((doc) => (doc.project.description = 'x'.repeat(300 * 1024))).issues[0]?.code).toBe(
            'CFG-407'
        )
        expect(parseConfig(' '.repeat(1100 * 1024)).issues[0]?.code).toBe('CFG-407')
    })

    it('refuses deep nesting with an issue instead of running out of stack', () => {
        const deep = `{"schemaVersion":1,"x":${'['.repeat(100_000)}${']'.repeat(100_000)}}`
        expect(parseConfig(deep).issues[0]).toMatchObject({ code: 'CFG-407', params: { max: 32 } })

        const cyclic: Doc = JSON.parse(JSON.stringify(minimal))
        cyclic.actions[0].executor.config.self = cyclic
        expect(parseConfig(cyclic).issues[0]?.code).toBe('CFG-407')
    })

    it('refuses forbidden keys at any depth the document allows', () => {
        const nested = (depth: number) => {
            let value: unknown = JSON.parse('{"__proto__": {"polluted": 1}}')
            for (let level = 0; level < depth; level++) {
                value = { next: value }
            }
            return value
        }
        const { issues } = parseWith((doc) => (doc.actions[0].executor.config.deep = nested(24)))
        expect(issues).toHaveLength(1)
        expect(issues[0]).toMatchObject({ code: 'CFG-114' })
        expect(issues[0]?.pointer).toHaveLength(30)
        expect(parseWith((doc) => (doc.actions[0].executor.config.deep = nested(70))).issues[0]?.code).toBe(
            'CFG-407'
        )
    })

    it('measures the size limit on compact JSON, not on formatting', () => {
        const big = JSON.parse(JSON.stringify(minimal)) as Doc
        big.variables = Array.from({ length: 100 }, (_, index) => ({
            key: `V${index}`,
            value: 'x'.repeat(1900)
        }))
        const compact = JSON.stringify(big)
        const pretty = `{${' '.repeat(100_000)}${compact.slice(1)}`
        expect(compact.length).toBeLessThan(256 * 1024)
        expect(pretty.length).toBeGreaterThan(256 * 1024)
        expect(parseConfig(pretty).issues).toEqual([])
    })

    it('needs schemaVersion', () => {
        expect(first((doc) => delete doc.schemaVersion)).toEqual({ code: 'CFG-102', path: 'schemaVersion' })
        expect(first((doc) => (doc.schemaVersion = 0))).toEqual({ code: 'CFG-103', path: 'schemaVersion' })
    })
})

describe('JSON Schema', () => {
    it('generates a strict schema for editors and the CLI', async () => {
        const { z } = await import('zod')
        const schema = z.toJSONSchema(projectConfigSchema, { io: 'input', unrepresentable: 'any' }) as Record<
            string,
            any
        >
        expect(schema.additionalProperties).toBe(false)
        expect(schema.required).toEqual(['schemaVersion', 'project', 'environments', 'releaseTypes'])
        expect(schema.properties.environments.items.properties.id.pattern).toBe('^[a-z][a-z0-9-]{0,39}$')
    })

    it('counts what JSON leaves out of an object input as nothing towards the size', () => {
        const document = JSON.parse(JSON.stringify(minimal)) as Record<string, unknown>

        for (let at = 0; at < 30_000; at++) {
            document[`unset${at}`] = undefined
        }

        expect(parseConfig(document).issues.map((issue) => issue.code)).not.toContain('CFG-407')
    })
})

describe('the key of an input', () => {
    it('is exported for a form to check before it writes one', () => {
        expect(inputKey.safeParse('ring_2').success).toBe(true)
        for (const key of ['Ring', '2nd', 'a-b', 'grant_context', 'x'.repeat(41)]) {
            expect(inputKey.safeParse(key).success).toBe(false)
        }
    })
})
