// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { connectionLimitIssues, connectionRefusal, connectionUses } from './connection-limits.ts'
import { parseConfig } from './parse.ts'
import { type OrgConnection, validateReferences } from './references.ts'

const PROJECT = '0193f2c4-0000-7000-8000-0000000000aa'
const open = { projectIds: null, protectedOnly: false }
const guarded = { protected: true }
const plain = { protected: false }

describe('connectionRefusal', () => {
    it('allows every project where none is listed, and those listed otherwise, whatever the case', () => {
        expect(connectionRefusal(open, PROJECT, plain)).toBeUndefined()

        const theirs = { ...open, projectIds: [PROJECT.toUpperCase()] }
        expect(connectionRefusal(theirs, PROJECT, plain)).toBeUndefined()
        for (const projectIds of [[], ['0193f2c4-0000-7000-8000-0000000000bb']]) {
            expect(connectionRefusal({ ...open, projectIds }, PROJECT, 'not_judged')).toBe(
                'project_not_allowed'
            )
        }
    })

    it('sends a protected-only connection to a protected environment alone', () => {
        const limits = { ...open, protectedOnly: true }

        expect(connectionRefusal(limits, PROJECT, guarded)).toBeUndefined()
        expect(connectionRefusal(limits, PROJECT, plain)).toBe('environment_not_protected')
        // Sent to no environment is not sent to a protected one; channels and sources are not sent to any.
        expect(connectionRefusal(limits, PROJECT, null)).toBe('environment_not_protected')
        expect(connectionRefusal(limits, PROJECT, 'not_judged')).toBeUndefined()
        expect(connectionRefusal({ ...limits, projectIds: [] }, PROJECT, guarded)).toBe('project_not_allowed')
    })
})

type Doc = Record<string, any>

const id = (at: number) => `0193f2c4-0000-7000-8000-${String(at).padStart(12, '0')}`
const CONNECTION = id(1)

/** A document that names a connection everywhere it can: by default the one, or each place its own. */
const everywhere = (of: (place: number) => string = () => CONNECTION): Doc => ({
    schemaVersion: 1,
    project: { slug: 'web', name: 'Web', defaultChannel: 'team' },
    sources: [{ id: 'repo', connection: of(1), kind: 'github', repo: 'acme/web' }],
    environments: [
        { id: 'production', name: 'Production', protected: true },
        {
            id: 'staging',
            name: 'Staging',
            health: { kind: 'connector', connection: of(2), application: 'web' }
        }
    ],
    releaseTypes: [
        {
            id: 'web',
            name: 'Web',
            detection: { sources: [{ kind: 'scm_tag', source: 'repo' }] },
            matching: { tagPattern: { value: 'v*' } }
        }
    ],
    channels: [{ id: 'team', kind: 'google_chat', connection: of(3), target: 'spaces/A' }],
    actions: [
        {
            id: 'deploy',
            label: 'Deploy',
            availability: { releaseTypes: ['web'], environments: ['production'] },
            executor: { kind: 'github.workflow_dispatch', connection: of(4), config: { workflow: 'd.yml' } },
            inputs: [
                {
                    key: 'branch',
                    label: 'Branch',
                    type: 'select',
                    options: {
                        remote: {
                            connection: of(5),
                            url: 'https://api.example.com/branches',
                            itemsPath: 'items',
                            valueField: 'name',
                            labelField: 'name'
                        }
                    }
                }
            ]
        }
    ]
})

const read = (document: Doc) => {
    const { config, issues } = parseConfig(JSON.parse(JSON.stringify(document)))
    if (!config) throw new Error(`does not parse: ${JSON.stringify(issues)}`)
    return config
}

const connections = (limits: Partial<OrgConnection>) =>
    new Map<string, OrgConnection>([
        [CONNECTION, { kind: 'github', capabilities: [], name: 'Deploys', ...limits }]
    ])

/** `code severity path` of what is said of `document` for `PROJECT`. */
const said = (
    document: Doc,
    limits: Partial<OrgConnection>,
    published?: Doc,
    project: string | null = PROJECT
) =>
    connectionLimitIssues(read(document), connections(limits), {
        id: project,
        ...(published && { published: read(published) })
    }).map((issue) => `${issue.code} ${issue.severity} ${issue.path}`)

const PLACES = [
    'sources[repo].connection',
    'environments[staging].health.connection',
    'actions[deploy].inputs[branch].options.remote.connection',
    'actions[deploy].executor.connection',
    'channels[team].connection'
]

describe('connectionUses', () => {
    it('is every place a connection that is not there is told of', () => {
        const config = read(everywhere(id))
        const missing = validateReferences(config, { connections: new Map() })
            .filter((issue) => issue.code === 'CFG-200')
            .map((issue) => issue.pointer.join('.'))

        expect(missing).toHaveLength(5)
        expect(
            connectionUses(config)
                .map((use) => use.pointer.join('.'))
                .sort()
        ).toEqual(missing.sort())
    })
})

describe('CFG-215, a project that may not use the connection', () => {
    const notTheirs = { projectIds: [id(9)] }
    const all = (severity: string) => PLACES.map((path) => `CFG-215 ${severity} ${path}`).sort()

    it('refuses every place that newly names it, and says who can change that', () => {
        expect(said(everywhere(), notTheirs).sort()).toEqual(all('error'))
        expect(said(everywhere(), { projectIds: [] }).sort()).toEqual(all('error'))

        const [first] = connectionLimitIssues(read(everywhere()), connections(notTheirs), { id: PROJECT })
        expect(first?.message).toContain('the connection `Deploys`')
        expect(first?.message).toContain('owner or admin of the organization')
    })

    it('says nothing where the project may use it, and judges a new project as in no list', () => {
        for (const limits of [{}, { projectIds: null }, { projectIds: [PROJECT] }]) {
            expect(said(everywhere(), limits)).toEqual([])
        }
        expect(said(everywhere(), { projectIds: [PROJECT] }, undefined, null).sort()).toEqual(all('error'))
        expect(said(everywhere(), {}, undefined, null)).toEqual([])
    })

    it('only warns of what is published as it is', () => {
        expect(said(everywhere(), notTheirs, everywhere()).sort()).toEqual(all('warning'))
    })

    it.each<[string, (document: Doc) => void, string]>([
        [
            'another action on the same connection',
            (d) => d.actions.push({ ...d.actions[0], id: 'again', inputs: [] }),
            'CFG-215 error actions[again].executor.connection'
        ],
        [
            'the action under another id',
            (d) => (d.actions[0].id = 'ship'),
            'CFG-215 error actions[ship].executor.connection'
        ],
        [
            'another channel on it',
            (d) => d.channels.push({ ...d.channels[0], id: 'other' }),
            'CFG-215 error channels[other].connection'
        ],
        [
            'an input of the same name in another action',
            (d) => d.actions.push({ ...d.actions[0], id: 'again' }),
            'CFG-215 error actions[again].inputs[branch].options.remote.connection'
        ]
    ])('takes %s for new', (_, edit, expected) => {
        const draft = everywhere()
        edit(draft)

        expect(said(draft, notTheirs, everywhere())).toContain(expected)
    })

    it('takes a place that moved to this connection from another for new', () => {
        const published = everywhere((place) => (place === 4 ? id(8) : CONNECTION))

        expect(said(everywhere(), notTheirs, published)).toContain(
            'CFG-215 error actions[deploy].executor.connection'
        )
    })
})

describe('CFG-216, a connection for protected environments only', () => {
    const only = { protectedOnly: true }
    const ACTION = 'actions[deploy].executor.connection'
    const INPUT = 'actions[deploy].inputs[branch].options.remote.connection'
    const HEALTH = 'environments[staging].health.connection'
    /** The action and its input are for `environments`. */
    const forThe = (...environments: string[]) => {
        const document = everywhere()
        document.actions[0].availability.environments = environments
        return document
    }
    const ofAction = (document: Doc, published?: Doc) =>
        said(document, only, published).filter((each) => each.endsWith(ACTION))

    // The health check here is of an environment that is not protected, and channels and sources of none.
    it('judges actions, their remote options and health checks, never channels and sources', () => {
        expect(said(forThe('production'), only)).toEqual([`CFG-216 error ${HEALTH}`])
        expect(said(forThe('staging'), only).sort()).toEqual(
            [`CFG-216 error ${ACTION}`, `CFG-216 error ${INPUT}`, `CFG-216 error ${HEALTH}`].sort()
        )
    })

    it('refuses an action for no environment', () => {
        expect(ofAction(forThe())).toEqual([`CFG-216 error ${ACTION}`])
    })

    it('warns where only some are protected, naming those nothing is sent for', () => {
        const draft = forThe('staging', 'production')

        expect(ofAction(draft)).toEqual([`CFG-216 warning ${ACTION}`])
        const message = connectionLimitIssues(read(draft), connections(only), { id: PROJECT }).find(
            (issue) => issue.path === ACTION
        )?.message
        expect(message).toContain('nothing is sent for `staging`.')
        expect(message).not.toContain('`production`')
    })

    it('only warns where it was published so, with no protected environment', () => {
        expect(ofAction(forThe('staging'), forThe('staging'))).toEqual([`CFG-216 warning ${ACTION}`])
        expect(ofAction(forThe(), forThe('staging'))).toEqual([`CFG-216 warning ${ACTION}`])
    })

    it.each<[string, (document: Doc) => void]>([
        ['its environment is made unprotected', (d) => (d.environments[0].protected = false)],
        ['the protected one is taken from it', (d) => (d.actions[0].availability.environments = ['staging'])]
    ])('refuses a published action where %s', (_, edit) => {
        const draft = forThe('production')
        edit(draft)

        expect(ofAction(draft, forThe('production'))).toEqual([`CFG-216 error ${ACTION}`])
    })

    it('says only that the project may not use it, where both hold', () => {
        expect(
            said(forThe('staging'), { ...only, projectIds: [] }).every((each) => each.startsWith('CFG-215'))
        ).toBe(true)
    })

    it('is part of the reference check only where a project is in question', () => {
        const config = read(forThe('staging'))
        const codes = (project?: { id: string }) =>
            validateReferences(config, { connections: connections(only), ...(project && { project }) })
                .map((issue) => issue.code)
                .filter((code) => code === 'CFG-216')

        expect(codes()).toEqual([])
        expect(codes({ id: PROJECT })).toHaveLength(3)
    })
})
