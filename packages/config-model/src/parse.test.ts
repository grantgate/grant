// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { EXAMPLES, minimal } from './examples.fixtures.ts'
import { parseConfig } from './parse.ts'
import { projectConfigSchema } from './schema.ts'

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
            color: 'teal',
            policies: { approvals: { required: 0 } }
        })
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
        expect(parseConfig(' '.repeat(257 * 1024)).issues[0]?.code).toBe('CFG-407')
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
})
