// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { EXAMPLES, minimal, web } from './examples.fixtures.ts'
import { parseConfig } from './parse.ts'
import { type OrgConnection, type ReferenceContext, validateReferences } from './references.ts'

type Doc = Record<string, any>
const GITHUB = '0193f2c4-0000-7000-8000-000000000001'
const SLACK = '0193f2c4-0000-7000-8000-000000000002'

const check = (base: object, edit: (doc: Doc) => void = () => {}, context: ReferenceContext = {}) => {
    const doc = JSON.parse(JSON.stringify(base)) as Doc
    edit(doc)
    const { config, issues } = parseConfig(doc)
    if (!config) {
        throw new Error(`does not parse: ${JSON.stringify(issues)}`)
    }
    return validateReferences(config, context).map((issue) => `${issue.code} ${issue.path}`)
}

describe('validateReferences', () => {
    it('can read legacy freeze schedules but reports each unevaluable cron for publish', () => {
        const issues = check(minimal, (doc) => {
            doc.environments[0].policies = {
                freeze: [
                    { id: 'legacy-step', cron: '4/3 * * * *', duration: '1h', reason: 'Maintenance' },
                    { id: 'weekend', cron: '0 18 * * FRI', duration: '62h', reason: 'Weekend' },
                    { id: 'legacy-days', cron: '0 18 15,* * FRI', duration: '1h', reason: 'Maintenance' },
                    { id: 'missing-day', cron: '0 18 31 FEB *', duration: '1h', reason: 'Maintenance' }
                ]
            }
        })
        expect(issues.filter((issue) => issue.startsWith('CFG-109 '))).toEqual([
            'CFG-109 environments[production].policies.freeze[legacy-step].cron',
            'CFG-109 environments[production].policies.freeze[legacy-days].cron',
            'CFG-109 environments[production].policies.freeze[missing-day].cron'
        ])
    })

    it.each([
        [
            'unknown release type',
            (d: Doc) => (d.actions[0].availability.releaseTypes = ['nope']),
            'CFG-204 actions[deploy].availability.releaseTypes[0]'
        ],
        [
            'unknown environment',
            (d: Doc) => (d.actions[0].availability.environments = ['staging']),
            'CFG-203 actions[deploy].availability.environments[0]'
        ],
        [
            'unknown source',
            (d: Doc) => (d.releaseTypes[0].detection.sources[0].source = 'other'),
            'CFG-202 releaseTypes[site].detection.sources[0].source'
        ],
        [
            'unknown default channel',
            (d: Doc) => (d.project.defaultChannel = 'nope'),
            'CFG-206 project.defaultChannel'
        ],
        [
            'unknown rule action',
            (d: Doc) =>
                (d.rules = [{ id: 'r', name: 'R', when: 'true', then: { disable: ['nope'] }, reason: 'x' }]),
            'CFG-205 rules[r].then.disable[0]'
        ],
        [
            'environment lock without environments',
            (d: Doc) => (d.actions[0].availability.environments = []),
            'CFG-211 actions[deploy].lock.scope'
        ],
        ['unsupported result mode', (d: Doc) => (d.actions[0].result = { mode: 'magic' }), 'parse'],
        [
            'checklist with another mode',
            (d: Doc) =>
                Object.assign(d.actions[0], {
                    executor: { kind: 'manual.checklist', config: {} },
                    mapping: {},
                    result: { mode: 'callback' }
                }),
            'CFG-505 actions[deploy].result.mode'
        ],
        [
            'mapping on checklist',
            (d: Doc) => (d.actions[0].executor = { kind: 'manual.checklist', config: {} }),
            'CFG-501 actions[deploy].mapping'
        ],
        [
            'grant_context mapped',
            (d: Doc) => (d.actions[0].mapping.grant_context = 'x'),
            'CFG-501 actions[deploy].mapping.grant_context'
        ],
        [
            'too many GitHub inputs',
            (d: Doc) =>
                (d.actions[0].mapping = Object.fromEntries(
                    Array.from({ length: 25 }, (_, i) => [`k${i}`, 'v'])
                )),
            'CFG-402 actions[deploy].mapping'
        ],
        [
            'executor without connection',
            (d: Doc) => delete d.actions[0].executor.connection,
            'CFG-102 actions[deploy].executor.connection'
        ],
        [
            'channel without connection',
            (d: Doc) => (d.channels = [{ id: 'c', kind: 'slack', target: 'C1' }]),
            'CFG-102 channels[c].connection'
        ],
        [
            'confirm none on protected',
            (d: Doc) => {
                d.environments[0].protected = true
                d.actions[0].guards = { confirm: 'none' }
            },
            'CFG-602 actions[deploy].guards.confirm'
        ],
        [
            'frozen card per type',
            (d: Doc) => (d.cards = [{ event: 'environment.frozen', releaseTypes: ['site'], blocks: [] }]),
            'CFG-214 cards[environment.frozen@*:site].releaseTypes'
        ],
        [
            'overlapping cards',
            (d: Doc) =>
                (d.cards = [
                    { event: 'release.ready', releaseTypes: ['site'], blocks: [] },
                    { event: 'release.ready', releaseTypes: ['site', 'other'], blocks: [] }
                ]),
            'CFG-213 cards[release.ready@*:other,site].releaseTypes'
        ]
    ])('%s → %s', (_, edit, expected) => {
        if (expected === 'parse') {
            const doc = JSON.parse(JSON.stringify(minimal))
            edit(doc)
            expect(parseConfig(doc).issues[0]?.code).toBe('CFG-106')
            return
        }
        expect(check(minimal, edit)).toContain(expected)
    })

    it.each([
        ['sends grant_context', {}, 25, 'maps 25 plus grant_context'],
        ['does not send it', { includeGrantContext: false }, 26, 'maps 26']
    ])('counts what an action that %s sends to GitHub, and says so', (_, settings, mapped, said) => {
        const doc = JSON.parse(JSON.stringify(minimal)) as Doc
        Object.assign(doc.actions[0].executor.config, settings)
        doc.actions[0].mapping = Object.fromEntries(Array.from({ length: mapped }, (_, i) => [`k${i}`, 'v']))
        const { config } = parseConfig(doc)

        const limit = config && validateReferences(config).find((issue) => issue.code === 'CFG-402')

        expect(limit?.message.endsWith(said)).toBe(true)
    })

    it('requires actions in one lock group to share a scope', () => {
        const issues = check(
            web,
            (d) => (d.actions[1].lock = { scope: 'release_environment', group: 'deploy' })
        )
        expect(issues).toContain('CFG-212 actions[rollback].lock.group')
    })

    it('warns about what the document alone can tell', () => {
        // The example takes its releases from a pushed tag, which Grant does not detect yet (CFG-714).
        expect(check(minimal)).toEqual([
            'CFG-714 releaseTypes[site].detection.sources[0].kind',
            'CFG-711 project.defaultChannel'
        ])
        expect(
            check(minimal, (d) => (d.actions[0].label = 'A label that is clearly longer than thirty'))
        ).toContain('CFG-701 actions[deploy].label')
        expect(check(minimal, (d) => (d.releaseTypes[0].detection.sources = []))).toContain(
            'CFG-708 releaseTypes[site].detection.sources'
        )
        expect(check(minimal, (d) => d.environments.push({ id: 'qa', name: 'QA' }))).toContain(
            'CFG-704 environments[qa]'
        )
        expect(check(minimal, (d) => d.releaseTypes.push({ ...d.releaseTypes[0], id: 'copy' }))).toContain(
            'CFG-710 releaseTypes[copy].matching.tagPattern'
        )
        expect(
            check(
                minimal,
                (d) =>
                    (d.rules = [
                        {
                            id: 'r',
                            name: 'R',
                            when: 'true',
                            then: { recommend: 'deploy', warn: ['deploy'] },
                            reason: 'x'
                        }
                    ])
            )
        ).toContain('CFG-703 rules[r].then')
        expect(
            check(minimal, (d) => {
                d.releaseTypes.push({
                    ...d.releaseTypes[0],
                    id: 'other',
                    matching: { tagPattern: { value: 'x*' } }
                })
                d.rules = [
                    {
                        id: 'r',
                        name: 'R',
                        when: 'true',
                        appliesTo: { releaseTypes: ['other'] },
                        then: { disable: ['deploy'] },
                        reason: 'x'
                    }
                ]
            })
        ).toContain('CFG-712 rules[r].then')
        // A run of an action with no environment has none, so a rule limited to some never applies to it.
        const limited = (environments: string[], own: string[]) =>
            check(minimal, (d) => {
                d.actions[0].availability.environments = own
                d.rules = [
                    {
                        id: 'r',
                        name: 'R',
                        when: 'true',
                        appliesTo: { environments },
                        then: { disable: ['deploy'] },
                        reason: 'x'
                    }
                ]
            })
        const env = 'production'
        expect(limited([env], [])).toContain('CFG-712 rules[r].then')
        expect(limited([], [])).not.toContain('CFG-712 rules[r].then')
        expect(limited([env], [env])).not.toContain('CFG-712 rules[r].then')
        expect(check(EXAMPLES.mobile)).toContain(
            'CFG-705 environments[production].policies.approvals.required'
        )
        expect(check(web)).toContain('CFG-709 actions[smoke-check].lock.scope')
    })

    /** The warnings of settings that nothing acts on, for `minimal` with these detection sources and paths. */
    const unread = (sources: object[], paths: string[] = []) => {
        const { config } = parseConfig({
            ...minimal,
            releaseTypes: [
                {
                    ...minimal.releaseTypes[0],
                    detection: { sources },
                    matching: { ...minimal.releaseTypes[0]?.matching, paths }
                }
            ]
        })

        return validateReferences(config as NonNullable<typeof config>).filter(({ code }) =>
            /^CFG-71[456]$/.test(code)
        )
    }
    const tag = { kind: 'scm_tag', source: 'repo' }
    const published = { kind: 'scm_release', source: 'repo' }
    const build = { kind: 'ci_run', source: 'repo', workflow: 'build.yml' }

    it('warns of each detection source that nothing acts on, at its kind, and never refuses one', () => {
        const found = unread([tag, { kind: 'api' }, published, build])

        expect(found.map(({ code, severity, path, params }) => [code, severity, path, params])).toEqual([
            [
                'CFG-714',
                'warning',
                'releaseTypes[site].detection.sources[0].kind',
                { type: 'site', kind: 'scm_tag' }
            ],
            [
                'CFG-714',
                'warning',
                'releaseTypes[site].detection.sources[2].kind',
                { type: 'site', kind: 'scm_release' }
            ],
            [
                'CFG-714',
                'warning',
                'releaseTypes[site].detection.sources[3].kind',
                { type: 'site', kind: 'ci_run' }
            ]
        ])
        expect(found[0]?.pointer).toEqual(['releaseTypes', 0, 'detection', 'sources', 0, 'kind'])
    })

    it.each([
        [
            'neither',
            [],
            'nothing can create a release of `site`: add the source `api` to announce them from CI over the API, or add the source `manual` to create them by hand'
        ],
        [
            '`api`',
            [{ kind: 'api' }],
            'this source creates nothing: announce releases of `site` from CI over the API'
        ],
        [
            '`manual`',
            [{ kind: 'manual' }],
            'this source creates nothing: create releases of `site` by hand, or add the source `api` to announce them from CI over the API'
        ],
        [
            '`api` and `manual`',
            [{ kind: 'api' }, { kind: 'manual' }],
            'this source creates nothing: announce releases of `site` from CI over the API, or create them by hand'
        ]
    ])('says what creates the releases of a type that lists %s besides', (_, others, instead) => {
        expect(unread([tag, ...others]).map(({ message }) => message)).toEqual([
            `Grant does not detect releases from \`scm_tag\` yet, so ${instead}`
        ])
    })

    it.each(['api', 'manual'])(
        'warns of what keeps a `%s` source from ever matching, at that field',
        (kind) => {
            const found = unread([
                { kind, source: 'repo' },
                { kind, workflow: 'build.yml' },
                { kind, source: 'repo', workflow: 'build.yml' }
            ])
            const at = 'releaseTypes[site].detection.sources'

            expect(
                found.map(({ code, severity, path, params }) => [code, severity, path, params?.field])
            ).toEqual([
                ['CFG-716', 'warning', `${at}[0].source`, 'source'],
                ['CFG-716', 'warning', `${at}[1].workflow`, 'workflow'],
                ['CFG-716', 'warning', `${at}[2].source`, 'source'],
                ['CFG-716', 'warning', `${at}[2].workflow`, 'workflow']
            ])
            const sent = kind === 'api' ? 'An announcement' : 'A release made by hand'
            expect(found[0]?.message).toBe(
                `${sent} names no \`source\`, so this \`${kind}\` source of \`site\` never matches: remove \`source\``
            )
        }
    )

    const announced = 'to announce them from CI over the API'

    it.each([
        [
            'an `api` source that names a repository',
            [{ kind: 'api', source: 'repo' }],
            `nothing can create a release of \`site\`: remove \`source\` from its \`api\` source ${announced}, or add the source \`manual\` to create them by hand`
        ],
        [
            'a `manual` source that names a workflow',
            [{ kind: 'manual', workflow: 'build.yml' }],
            `nothing can create a release of \`site\`: add the source \`api\` ${announced}, or remove \`workflow\` from its \`manual\` source to create them by hand`
        ],
        [
            'both, each with what it names',
            [
                { kind: 'api', source: 'repo', workflow: 'build.yml' },
                { kind: 'manual', source: 'repo' }
            ],
            `nothing can create a release of \`site\`: remove \`source\` and \`workflow\` from its \`api\` source ${announced}, or remove \`source\` from its \`manual\` source to create them by hand`
        ],
        [
            'an `api` source that never matches beside `manual`',
            [{ kind: 'api', workflow: 'build.yml' }, { kind: 'manual' }],
            `this source creates nothing: create releases of \`site\` by hand, or remove \`workflow\` from its \`api\` source ${announced}`
        ],
        [
            'one `api` source that matches beside one that never does',
            [{ kind: 'api', source: 'repo' }, { kind: 'api' }],
            'this source creates nothing: announce releases of `site` from CI over the API'
        ]
    ])('does not count among what creates releases: %s', (_, others, instead) => {
        const [warned] = unread([tag, ...others])

        expect([warned?.code, warned?.message]).toEqual([
            'CFG-714',
            `Grant does not detect releases from \`scm_tag\` yet, so ${instead}`
        ])
    })

    it('says nothing of `api` and `manual`', () => {
        expect(unread([{ kind: 'api' }, { kind: 'manual' }])).toEqual([])
    })

    it('warns once of `paths`, which no release type is told apart by', () => {
        const found = unread([{ kind: 'api' }], ['apps/web/**', 'packages/**'])

        expect(found.map(({ code, severity, path }) => [code, severity, path])).toEqual([
            ['CFG-715', 'warning', 'releaseTypes[site].matching.paths']
        ])
        expect(found[0]?.message).toBe(
            'Grant does not read `paths` yet: which release types a tag goes to is decided without them. Tell types apart by their tag patterns or `branches`, or name the type in the announcement'
        )
    })

    it('checks connections against the organization when it is known', () => {
        const connections = new Map<string, OrgConnection>([
            [
                GITHUB,
                {
                    kind: 'github',
                    capabilities: ['scm', 'executor'],
                    executorKinds: ['github.workflow_dispatch']
                }
            ],
            [SLACK, { kind: 'slack', capabilities: ['notifier'] }]
        ])
        const bound = (d: Doc) => {
            d.sources[0].connection = GITHUB
            d.actions[0].executor.connection = GITHUB
        }

        expect(check(minimal, bound, { connections })).toEqual([
            'CFG-714 releaseTypes[site].detection.sources[0].kind',
            'CFG-711 project.defaultChannel'
        ])
        expect(
            check(
                minimal,
                (d) => {
                    bound(d)
                    d.actions[0].executor.connection = SLACK
                },
                { connections }
            )
        ).toContain('CFG-201 actions[deploy].executor.connection')
        expect(
            check(
                minimal,
                (d) => {
                    bound(d)
                    d.sources[0].connection = '0193f2c4-0000-7000-8000-0000000000ff'
                },
                { connections }
            )
        ).toContain('CFG-200 sources[repo].connection')

        // A remote list's connection must be the organization's too, of any kind.
        const remote = (connection: string) => (d: Doc) => {
            bound(d)
            d.actions[0].inputs = [
                {
                    key: 'branch',
                    label: 'Branch',
                    type: 'select',
                    options: {
                        remote: {
                            connection,
                            url: 'https://api.example.com/branches',
                            itemsPath: 'items',
                            valueField: 'name',
                            labelField: 'name'
                        }
                    }
                }
            ]
        }
        const missing = '0193f2c4-0000-7000-8000-0000000000ff'

        expect(check(minimal, remote(missing), { connections })).toContain(
            'CFG-200 actions[deploy].inputs[branch].options.remote.connection'
        )
        expect(check(minimal, remote(SLACK), { connections })).toEqual([
            'CFG-714 releaseTypes[site].detection.sources[0].kind',
            'CFG-711 project.defaultChannel'
        ])

        // A connection whose connector this Grant no longer offers serves nothing, a remote list included.
        const gone = new Map([
            ...connections,
            [missing, { kind: 'jenkins', capabilities: [], offered: false }]
        ])

        expect(check(minimal, remote(missing), { connections: gone })).toContain(
            'CFG-201 actions[deploy].inputs[branch].options.remote.connection'
        )

        // No connector checks environment health: a connection there says what to use instead.
        const health = check(
            minimal,
            (d) => {
                bound(d)
                d.environments[0].health = { kind: 'connector', connection: GITHUB, application: 'web' }
            },
            { connections }
        )

        expect(health).toContain('CFG-201 environments[production].health.connection')

        // Said as what would work, since no connection of any kind could.
        const { config } = parseConfig(
            JSON.parse(
                JSON.stringify({
                    ...minimal,
                    sources: [{ ...minimal.sources[0], connection: GITHUB }],
                    environments: [
                        {
                            id: 'production',
                            name: 'Production',
                            health: { kind: 'connector', connection: GITHUB, application: 'web' }
                        }
                    ]
                })
            )
        )

        expect(
            validateReferences(config as NonNullable<typeof config>, { connections }).find(
                (issue) => issue.path === 'environments[production].health.connection'
            )?.message
        ).toContain('Use `health.kind: http`')
    })

    it('enforces organization guardrails', () => {
        const guardrails = { minApprovalsOnProtected: 2, preventSelfApprovalOnProtected: true }
        const issues = check(web, (d) => (d.environments[1].policies.approvals.preventSelfApproval = false), {
            guardrails
        })
        expect(issues).toContain('CFG-601 environments[production].policies.approvals.required')
        expect(issues).toContain('CFG-603 environments[production].policies.approvals.preventSelfApproval')
    })

    it('reports unbound placeholders when publishing', () => {
        const issues = check(minimal, () => {}, { requireBound: true })
        expect(issues).toContain('CFG-604 sources[repo].connection')
        expect(issues).toContain('CFG-604 actions[deploy].executor.connection')
    })
})
