// SPDX-License-Identifier: Apache-2.0
// Every finding of a document's structure is named, so that a page can say it in another language.

import type { Words } from '@grantgate/words'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { connectionLimitIssues } from './connection-limits.ts'
import { minimal } from './examples.fixtures.ts'
import { readExport } from './export.ts'
import { createMigrator } from './migrate.ts'
import { parseConfig } from './parse.ts'
import { type ReferenceContext, validateReferences } from './references.ts'
import { LIMITS, type ProjectConfig } from './schema.ts'

type Doc = Record<string, any>
type Edit = (doc: Doc) => void

const edited = (edit: Edit) => {
    const doc = JSON.parse(JSON.stringify(minimal)) as Doc
    edit(doc)

    return doc
}
const project =
    (change: Doc): Edit =>
    (doc) => {
        Object.assign(doc.project, change)
    }
const environment =
    (change: Doc): Edit =>
    (doc) => {
        Object.assign(doc.environments[0], change)
    }
const policies = (change: Doc) => environment({ policies: change })
const action =
    (change: Doc): Edit =>
    (doc) => {
        Object.assign(doc.actions[0], change)
    }
const type =
    (change: Doc): Edit =>
    (doc) => {
        Object.assign(doc.releaseTypes[0], change)
    }
const calver = (calverFormat: string) => type({ version: { scheme: 'calver', calverFormat } })
const freeze = (change: Doc) => ({ id: 'a', reason: 'Audit', ...change })
const rule = (then: Doc): Edit => {
    return (doc) => {
        doc.rules = [{ id: 'r', name: 'R', when: 'true', then, reason: 'No' }]
    }
}
const CONNECTION = '00000000-0000-4000-8000-000000000000'
const source = (change: Doc): Edit => {
    const connection = CONNECTION

    return (doc) => {
        doc.sources = [{ id: 'main', connection, kind: 'github', repo: 'acme/app', ...change }]
        doc.releaseTypes[0].detection.sources[0].source = 'main'
    }
}
const times = <T>(count: number, make: (index: number) => T) =>
    Array.from({ length: count }, (_, i) => make(i))

/** A change to the smallest document for every saying it can cause. */
const CAUSES: Array<[string, Edit]> = [
    ['CFG-101', (doc) => (doc.colour = 'red')],
    ['CFG-102.required', (doc) => delete doc.project.name],
    ['CFG-102.empty', project({ name: '' })],
    ['CFG-102.least', source({ repo: 'a' })],
    ['CFG-102.source', type({ detection: { sources: [{ kind: 'scm_tag' }] } })],
    ['CFG-102.workflow', type({ detection: { sources: [{ kind: 'ci_run', source: 'repo' }] } })],
    ['CFG-102.options', type({ fields: [{ key: 'a', label: 'A', type: 'enum' }] })],
    ['CFG-102.outcome', rule({})],
    ['CFG-103.type', project({ name: 1 })],
    ['CFG-103.start_time', policies({ businessHours: { days: { mon: [['24:00', '24:00']] } } })],
    ['CFG-103.end_time', policies({ businessHours: { days: { mon: [['09:00', '25:00']] } } })],
    ['CFG-103.format', environment({ health: { kind: 'http', url: 'http://acme.test' } })],
    [
        'CFG-103.most',
        environment({ health: { kind: 'http', url: 'https://acme.test', expectStatus: [900] } })
    ],
    ['CFG-103.least', environment({ health: { kind: 'http', url: 'https://acme.test', expectStatus: [1] } })],
    ['CFG-103.number', action({ executor: { kind: 'manual.checklist', config: { a: Number.NaN } } })],
    ['CFG-103.schema_version', (doc) => (doc.schemaVersion = 0)],
    ['CFG-103.single_line', project({ name: 'a\nb' })],
    ['CFG-103.control', project({ description: 'a\u0001b' })],
    ['CFG-103.connection_id', source({ connection: 'nope' })],
    ['CFG-103.email', policies({ approvals: { approvers: { users: ['nope'] } } })],
    [
        'CFG-103.freeze_end',
        policies({
            freezeDates: [freeze({ start: '2027-01-02T00:00:00Z', end: '2027-01-01T00:00:00Z' })]
        })
    ],
    ['CFG-103.hours', policies({ businessHours: { days: { mon: [['17:00', '09:00']] } } })],
    ['CFG-103.repo', source({ repo: 'acme-app' })],
    ['CFG-103.branch', source({ defaultBranch: 'a..b' })],
    ['CFG-103.version_group', type({ version: { scheme: 'regex', pattern: 'v(\\d+)' } })],
    ['CFG-103.calver_stray', calver('YYYY.WW')],
    ['CFG-103.calver_none', calver('...')],
    ['CFG-103.calver_twice', calver('YYYY.YY')],
    ['CFG-103.calver_separator', calver('MINORMICRO')],
    ['CFG-103.calver_separator_fixed', calver('YYYYMMDD')],
    ['CFG-103.record_key', action({ mapping: { ['k'.repeat(201)]: 1 } })],
    ['CFG-104.id', project({ slug: 'No Good' })],
    ['CFG-104.key', action({ inputs: [{ key: 'No Good', label: 'A', type: 'string' }] })],
    ['CFG-104.name', (doc) => (doc.variables = [{ key: 'no good', value: 'x' }])],
    ['CFG-105', (doc) => doc.environments.push(doc.environments[0])],
    ['CFG-106.one_of', action({ executor: { kind: 'fax.send' } })],
    ['CFG-106.one_of', environment({ health: { kind: 'ping' } })],
    ['CFG-106.invalid', action({ inputs: [{ key: 'a', label: 'A', type: 'string', default: {} }] })],
    ['CFG-107.schema', (doc) => (doc.schemaVersion = 9)],
    ['CFG-108.format', policies({ approvals: { expiresAfter: 'soon' } })],
    ['CFG-108.range', policies({ approvals: { expiresAfter: '90d' } })],
    [
        'CFG-108.least',
        action({ inputs: [{ key: 'a', label: 'A', type: 'date', validation: { after: 'soon' } }] })
    ],
    ['CFG-109.cron', policies({ freeze: [freeze({ cron: 'daily', duration: '1h' })] })],
    ['CFG-110', project({ timezone: 'GMT+7' })],
    ['CFG-111', project({ color: 'beige' })],
    ['CFG-112', project({ icon: 'Not An Icon' })],
    ['CFG-113.items', (doc) => (doc.sources = times(11, (i) => ({ ...doc.sources[0], id: `s${i}` })))],
    ['CFG-113.characters', project({ name: 'n'.repeat(61) })],
    ['CFG-114.reserved_id', environment({ id: 'all' })],
    ['CFG-114.grant_context', action({ inputs: [{ key: 'grant_context', label: 'A', type: 'string' }] })],
    ['CFG-114.reserved_key', action({ mapping: { constructor: 'x' } })],
    ['CFG-400.items', (doc) => (doc.actions = times(LIMITS.actions + 1, () => doc.actions[0]))],
    [
        'CFG-401.items',
        action({ inputs: times(LIMITS.inputs + 1, (i) => ({ key: `a${i}`, label: 'A', type: 'string' })) })
    ],
    ['CFG-403.items', (doc) => (doc.rules = times(LIMITS.rules + 1, () => ({})))],
    [
        'CFG-404.items',
        (doc) => (doc.environments = times(LIMITS.environments + 1, (i) => ({ id: `e${i}`, name: 'E' })))
    ],
    ['CFG-405.items', (doc) => (doc.releaseTypes = times(LIMITS.releaseTypes + 1, () => ({})))],
    ['CFG-406.items', type({ fields: times(LIMITS.fields + 1, () => ({})) })],
    ['CFG-408.items', (doc) => (doc.channels = times(LIMITS.channels + 1, () => ({})))],
    ['CFG-407.size', project({ description: 'd'.repeat(LIMITS.documentBytes) })],
    [
        'CFG-407.depth',
        (doc) => {
            let deep: unknown = 'x'
            for (let i = 0; i < LIMITS.depth; i++) deep = { deep }
            doc.project.description = deep
        }
    ]
]

const idsOf = (words: unknown) => {
    const { id, message } = words as Words & { message?: Words[] }

    return id ? [id] : (message ?? []).map((part) => part.id)
}

describe('the words of a structure finding', () => {
    it.each(CAUSES)('names %s', (id, edit) => {
        const { issues } = parseConfig(edited(edit))

        expect(issues.flatMap((issue) => idsOf(issue.words ?? {}))).toContain(id)
        expect(issues.flatMap(untold)).toEqual([])
    })

    it.each([
        ['CFG-100.json', '{'],
        ['CFG-100.object', '[]'],
        ['CFG-407.size', ' '.repeat(LIMITS.documentBytes * 4 + 1)]
    ])('names %s for a text that is no document', (id, text) => {
        const [issue] = parseConfig(text).issues

        expect(issue?.words).toMatchObject({ id })
        expect(untold(issue ?? {})).toEqual([])
    })

    it('names both the header it hides and what is wrong with it', () => {
        const headers = { 'sk-acme-0123456789': Number.NaN }
        const [issue] = parseConfig(
            edited(action({ executor: { kind: 'http.request', config: { headers } } }))
        ).issues

        expect(issue?.words).toEqual({
            message: [{ id: 'config.header_at', params: { at: 1, length: 18 } }, { id: 'CFG-103.number' }]
        })
        expect(untold(issue ?? {})).toEqual([])
    })

    it('names a format the schema has no words of its own for', () => {
        const metadata = { id: 'Not An Id', name: 'A', version: '1.0.0', description: 'A' }
        const file = { kind: 'grant.template', exportVersion: 1, grantVersion: '0.1.0', metadata }
        const issues = readExport({ ...file, document: minimal }).issues
        const named = issues.filter(({ path }) => path === 'metadata.id')

        expect(named.map((issue) => issue.words)).toEqual([{ id: 'CFG-103.pattern' }])
    })

    it('names what a migration refuses', () => {
        const { issue } = createMigrator({}, 1)({ schemaVersion: 2 })

        expect(issue?.words).toEqual({ id: 'CFG-107.schema', params: { version: 2, supported: 1 } })
    })
})

describe('the words of what a document refers to', () => {
    const OTHER = '0193f2c4-0000-7000-8000-000000000002'
    const PROJECT = '0193f2c4-0000-7000-8000-0000000000aa'
    const github = { kind: 'github', capabilities: ['scm', 'executor'] }
    const context: ReferenceContext = { connections: new Map([[CONNECTION, github]]) }
    const config = () => {
        const parsed = parseConfig(edited(source({})))
        if (!parsed.config) throw new Error(JSON.stringify(parsed.issues))

        return parsed.config as Doc & ProjectConfig
    }
    const findings = (edit: Edit, given: ReferenceContext = context) => {
        const changed = config()
        edit(changed)

        return validateReferences(changed, given)
    }
    const connected: Edit = (doc) => (doc.actions[0].executor.connection = CONNECTION)
    const channel = (change: Doc): Edit => {
        return (doc) => (doc.channels = [{ id: 'team', kind: 'google_chat', target: 'a', ...change }])
    }
    const cron = (written: string): Edit => {
        return (doc) => (doc.environments[0].policies.freeze = [freeze({ cron: written, duration: '1h' })])
    }

    const causes: Array<[string, Edit, ReferenceContext?]> = [
        ['CFG-102.connection', (doc) => delete doc.actions[0].executor.connection],
        ['CFG-102.connection', channel({})],
        ['CFG-109.no_date', cron('0 0 31 2 *')],
        ['CFG-109.fields', cron('4/3 * * * *')],
        ['CFG-200', (doc) => (doc.sources[0].connection = OTHER)],
        ['CFG-201.gone', connected, { connections: new Map([[CONNECTION, { ...github, offered: false }]]) }],
        [
            'CFG-201.health',
            (doc) =>
                (doc.environments[0].health = { kind: 'connector', connection: CONNECTION, application: 'a' })
        ],
        ['CFG-201.unusable', channel({ connection: CONNECTION })],
        ['CFG-202', (doc) => (doc.releaseTypes[0].detection.sources[0].source = 'gone')],
        ['CFG-203', (doc) => doc.actions[0].availability.environments.push('gone')],
        ['CFG-204', (doc) => doc.actions[0].availability.releaseTypes.push('gone')],
        [
            'CFG-205',
            (doc) => {
                const appliesTo = { releaseTypes: [], environments: [] }
                const then = { recommend: 'gone', warn: [], disable: [], hide: [], requireApproval: [] }
                doc.rules = [{ id: 'r', name: 'R', when: 'true', appliesTo, then, reason: 'No' }]
            }
        ],
        ['CFG-206', (doc) => (doc.project.defaultChannel = 'gone')]
    ]

    it.each(causes)('names %s', (id, edit, given) => {
        const named = findings(edit, given).filter((issue) => idsOf(issue.words ?? {}).includes(id))

        expect(named).not.toEqual([])
        expect(named.flatMap(untold)).toEqual([])
    })

    /** The environment protected, as the guardrails and several warnings ask. */
    const guarded =
        (then: Edit): Edit =>
        (doc) => {
            doc.environments[0].protected = true
            then(doc)
        }
    const detected =
        (...sources: Doc[]): Edit =>
        (doc) => {
            doc.releaseTypes[0].detection.sources = sources
        }
    const executor =
        (kind: string, mode?: string): Edit =>
        (doc) => {
            doc.actions[0].executor.kind = kind
            doc.actions[0].result.mode = mode
        }
    const ruled =
        (then: Doc, environments: string[] = []): Edit =>
        (doc) => {
            const none = { recommend: undefined, warn: [], disable: [], hide: [], requireApproval: [] }
            const appliesTo = { releaseTypes: [], environments }
            const outcome = { ...none, ...then }
            doc.environments.push({ ...doc.environments[0], id: 'staging' })
            doc.rules = [{ id: 'r', name: 'R', when: 'true', appliesTo, then: outcome, reason: 'No' }]
        }
    const cards =
        (event: string, channelId: string | null, ...releaseTypes: string[]): Edit =>
        (doc) => {
            const card = { event, channel: channelId, releaseTypes, blocks: [] }
            doc.channels = [{ id: 'team', kind: 'webhook', target: 'a' }]
            doc.cards = [card, card]
        }
    const guardrails = { minApprovalsOnProtected: 2, preventSelfApprovalOnProtected: true }

    const rules: Array<[string, Edit, ReferenceContext?]> = [
        ['CFG-213.every', cards('run.started', null)],
        ['CFG-213.channel', cards('run.started', 'team', 'site')],
        ['CFG-214', cards('environment.frozen', null, 'site')],
        ['CFG-211', (doc) => (doc.actions[0].availability.environments = [])],
        [
            'CFG-212',
            (doc) => {
                doc.actions[0].lock = { scope: 'environment', group: 'ship' }
                doc.actions.push({ ...doc.actions[0], id: 'back', lock: { scope: 'release', group: 'ship' } })
            }
        ],
        ['CFG-402', (doc) => (doc.actions[0].mapping = Object.fromEntries(times(25, (i) => [`a${i}`, 'x'])))],
        ['CFG-500', executor('http.request', 'provider_status')],
        ['CFG-505', executor('manual.checklist', 'callback')],
        ['CFG-501.none', executor('manual.checklist')],
        ['CFG-501.key', (doc) => (doc.actions[0].mapping = { 'bad key': 'x' })],
        ['CFG-601', guarded((doc) => (doc.environments[0].policies.approvals.required = 1)), { guardrails }],
        ['CFG-602', guarded((doc) => (doc.actions[0].guards.confirm = 'none'))],
        [
            'CFG-603',
            guarded((doc) => (doc.environments[0].policies.approvals.preventSelfApproval = false)),
            { guardrails }
        ],
        [
            'CFG-603',
            guarded((doc) => (doc.actions[0].guards.approvals.preventSelfApproval = false)),
            { guardrails }
        ],
        ['CFG-604', () => {}, { requireBound: true }],
        ['CFG-701', (doc) => (doc.actions[0].label = 'a'.repeat(31))],
        ['CFG-703', ruled({ recommend: 'deploy', warn: ['deploy'] })],
        ['CFG-704', (doc) => doc.environments.push({ ...doc.environments[0], id: 'staging' })],
        ['CFG-705', guarded((doc) => (doc.environments[0].policies.approvals.required = 0))],
        ['CFG-708', detected()],
        ['CFG-709', guarded((doc) => (doc.actions[0].lock.scope = 'none'))],
        ['CFG-710', (doc) => doc.releaseTypes.push({ ...doc.releaseTypes[0], id: 'other' })],
        ['CFG-711', () => {}],
        ['CFG-712', ruled({ recommend: 'deploy' }, ['staging'])],
        ['CFG-715', (doc) => (doc.releaseTypes[0].matching.paths = ['apps/**'])],
        ['CFG-716', detected({ kind: 'api', source: 'main' })],
        ['CFG-716', detected({ kind: 'manual', workflow: 'build.yml' })]
    ]

    it.each(rules)('names the rule %s', (id, edit, given) => {
        const named = findings(edit, given ?? context).filter((issue) =>
            idsOf(issue.words ?? {}).includes(id)
        )

        expect(named).not.toEqual([])
        expect(named.flatMap(untold)).toEqual([])
    })

    // One sentence with several endings: which is said goes by what else the release type lists.
    const scm = { kind: 'scm_tag', source: 'main' }
    const api = { kind: 'api' }
    const manual = { kind: 'manual' }
    it.each([
        [[scm, api], 'listed', 'none'],
        [[scm, api, manual], 'listed', 'listed'],
        [[scm, manual], 'add', 'listed'],
        [[scm, manual, { ...api, source: 'main' }], 'source', 'listed'],
        [[scm], 'add', 'add'],
        [[scm, { ...api, workflow: 'a' }, { ...manual, source: 'main', workflow: 'a' }], 'workflow', 'both']
    ])('says what would let a release in beside %j', (sources, asApi, byHand) => {
        const [issue] = findings(detected(...sources)).filter(({ code }) => code === 'CFG-714')

        expect(issue?.words).toEqual({
            id: 'CFG-714',
            params: { kind: 'scm_tag', type: 'site', api: asApi, manual: byHand }
        })
        expect(untold(issue ?? {})).toEqual([])
    })

    /** A configuration that names one connection in every kind of place there is. */
    const everywhere: Edit = (doc) => {
        connected(doc)
        doc.sources[0].connection = CONNECTION
        const health = { kind: 'connector', connection: CONNECTION, application: 'a' }
        doc.environments[0].health = health
        doc.environments.push({
            ...doc.environments[0],
            id: 'staging',
            protected: false,
            health: { kind: 'none' }
        })
        doc.environments[0].protected = true
        doc.actions[0].inputs = [{ key: 'tag', options: { remote: { connection: CONNECTION } } }]
        channel({ connection: CONNECTION })(doc)
    }
    const limited = (limits: object, published = false, edit: Edit = everywhere) => {
        const changed = config()
        edit(changed)
        const found = { ...github, capabilities: ['scm', 'executor', 'health', 'notifier'], name: 'Acme' }
        const project = { id: PROJECT, published: published ? changed : undefined }

        return connectionLimitIssues(changed, new Map([[CONNECTION, { ...found, ...limits }]]), project)
    }

    it('names each place a connection the project may not use is named from', () => {
        const issues = limited({ projectIds: [] })

        expect(issues.map((issue) => (issue.words as Words).params?.place)).toEqual([
            'source',
            'health',
            'input',
            'action',
            'channel'
        ])
        expect(issues.flatMap(untold)).toEqual([])
    })

    it('says after the finding that what is published already does not stop a publish', () => {
        const [issue] = limited({ projectIds: [] }, true)

        expect(idsOf(issue?.words)).toEqual(['CFG-215', 'config.already_published'])
        expect(untold(issue ?? {})).toEqual([])
    })

    it('names the environments a protected-only connection sends nothing for, and a use for none', () => {
        const some: Edit = (doc) => {
            everywhere(doc)
            doc.actions[0].availability.environments = ['production', 'staging']
        }
        const none: Edit = (doc) => {
            everywhere(doc)
            doc.actions[0].availability.environments = ['staging']
        }
        const only = { protectedOnly: true }
        const partly = limited(only, false, some).find((issue) => issue.pointer[2] === 'executor')
        const wholly = limited(only, false, none).find((issue) => issue.pointer[2] === 'executor')

        expect(partly?.words).toMatchObject({ id: 'CFG-216.some', params: { envs: ['staging'] } })
        expect(wholly?.words).toMatchObject({ id: 'CFG-216.none' })
        expect([partly, wholly].flatMap((issue) => untold(issue ?? {}))).toEqual([])
    })
})
