// SPDX-License-Identifier: Apache-2.0
import { parseConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { TOO_MUCH_TOGETHER } from './action-rules.ts'
import type { ReleaseRecord } from './ports.ts'
import { placeActions, releaseButtons, releasePlaces } from './release-actions.ts'
import { newWorkBudget } from './work-budget.ts'

const CONNECTION = '0193d1f2-0000-7000-8000-00000000c001'
/** A Friday. */
const NOW = new Date('2026-12-11T11:00:00Z')

const action = (id: string, environments: string[], more: Record<string, unknown> = {}) => ({
    id,
    label: id[0]?.toUpperCase() + id.slice(1),
    availability: { releaseTypes: ['web'], environments },
    executor: { connection: CONNECTION, kind: 'http.request', config: { path: '/go' } },
    ...more
})

const rule = (id: string, then: object, more: object = {}) => ({
    id,
    name: id,
    when: 'true',
    then,
    reason: `Because ${id}.`,
    ...more
})

/** Two environments declared against their order, and three actions in none of the order they are shown in. */
function configOf(change: (document: Record<string, any>) => void = () => {}) {
    const document: Record<string, any> = {
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web' },
        environments: [
            { id: 'production', name: 'Production', order: 2 },
            { id: 'staging', name: 'Staging', order: 1 }
        ],
        releaseTypes: [
            {
                id: 'web',
                name: 'Web',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } }
            }
        ],
        actions: [
            action('tell', []),
            action('ship', ['production', 'staging'], { order: 2 }),
            action('wipe', ['staging'], { order: 1, style: 'danger' })
        ]
    }
    change(document)
    const parsed = parseConfig(document)

    if (!parsed.config) throw new Error(JSON.stringify(parsed.issues))

    return parsed.config
}

const release = {
    id: '0193d1f2-0000-7000-8000-0000000000e1',
    releaseTypeId: 'web',
    tag: 'v1.2.0',
    version: {
        scheme: 'semver',
        raw: '1.2.0',
        major: 1,
        minor: 2,
        patch: 0,
        prerelease: [],
        build: []
    },
    commitSha: null,
    ref: null,
    url: null,
    status: 'ready',
    source: 'api',
    fields: {},
    revision: 3,
    createdAt: NOW,
    supersededBy: null,
    authors: [],
    changes: [],
    changesCount: 0,
    buildUrl: null
} as unknown as ReleaseRecord
const project = { id: '0193d1f2-0000-7000-8000-0000000000b1', slug: 'web', name: 'Web' }

const buttons = (change?: (document: Record<string, any>) => void, of: ReleaseRecord = release) =>
    releaseButtons({
        deploymentRuns: [],
        release: of,
        config: configOf(change),
        project,
        now: NOW,
        revision: 7
    })

/** Each button as `op actionId@environmentId`. */
const offered = (change?: (document: Record<string, any>) => void, of?: ReleaseRecord) =>
    buttons(change, of).auto.map(
        ({ payload }) => `${payload?.op} ${payload?.actionId}@${payload?.environmentId ?? '-'}`
    )

describe('the buttons of a release', () => {
    it('judges a rule by what is in the release, with a pull request as a whole number', () => {
        const blocked = (document: Record<string, any>) => {
            document.rules = [
                rule('held', { disable: ['ship'] }, { when: 'release.changes.exists(c, c.pr == 12)' })
            ]
        }
        const change = {
            sha: '',
            message: 'a',
            authorName: null,
            authorLogin: null,
            issueKeys: [],
            prUrl: null,
            committedAt: null
        }
        const of = (prNumber: number) => ({ ...release, changes: [{ ...change, prNumber }], changesCount: 1 })

        expect(offered(blocked, of(12))).not.toContain('run ship@production')
        expect(offered(blocked, of(13))).toContain('run ship@production')
    })

    it('fails a rule that reads a list the release was told none of, so what it holds stays held', () => {
        const change = {
            sha: '',
            message: 'a',
            authorName: null,
            authorLogin: null,
            prNumber: 1,
            prUrl: null,
            issueKeys: [],
            committedAt: null
        }
        const authors = [{ name: 'Ann', login: 'ann', commits: 1 }]
        const told = { ...release, changes: [change], changesCount: 1, authors }
        const ships = (when: string, of: ReleaseRecord) =>
            offered((document) => {
                document.rules = [rule('held', { disable: ['ship'] }, { when })]
            }, of).includes('run ship@production')

        for (const when of [
            'size(release.changes) > 50 || release.changesTruncated',
            'release.changes.exists(c, c.pr == 12)',
            'release.authors.exists(a, a.login == "bo")',
            '!release.changesTruncated && size(release.authors) > 5'
        ]) {
            expect([when, ships(when, release), ships(when, told)]).toEqual([when, false, true])
        }
        // What a guarded condition makes of a list it was not told is the rule's own choice.
        expect(ships('release.changes != null && size(release.changes) > 50', release)).toBe(true)
        expect(ships('release.changes == null || size(release.changes) > 50', release)).toBe(false)
    })

    it('writes an empty list where the reason of a rule reads one it was told none of', () => {
        const config = configOf((document) => {
            const reason = 'By [{{ release.authors | join }}], with [{{ release.changes | join }}].'
            document.rules = [
                rule('held', { disable: ['ship'] }, { when: 'release.changes == null', reason })
            ]
        })
        const [first] = releasePlaces({ deploymentRuns: [], release, config, project, now: NOW })

        expect(first?.rules.applied).toMatchObject([{ reason: 'By [], with [].' }])
    })

    it('offers each action where it runs, by the environment’s order and then the action’s', () => {
        expect(offered()).toEqual([
            'run wipe@staging',
            'run ship@staging',
            'run ship@production',
            'run tell@-'
        ])
    })

    it('names the environment only where the card has an action for more than one', () => {
        expect(buttons().auto.map(({ label }) => label)).toEqual([
            'Wipe',
            'Ship · Staging',
            'Ship · Production',
            'Tell'
        ])
        expect(
            buttons((document) => {
                document.rules = [
                    rule('stop', { hide: ['ship'] }, { appliesTo: { environments: ['staging'] } })
                ]
            }).auto.map(({ label }) => label)
        ).toEqual(['Wipe', 'Ship', 'Tell'])
    })

    describe('with names longer than a button holds', () => {
        /** `ship` in staging and production, under these names. */
        const shipped = (action: string, staging: string, production: string) =>
            buttons((document) => {
                document.actions = [
                    { ...document.actions[1], label: action, availability: document.actions[1].availability }
                ]
                document.environments[1].name = staging
                document.environments[0].name = production
            }).auto.map(({ label }) => label)

        it('cuts the action’s label and keeps each environment’s name', () => {
            expect(shipped('Build and submit to the stores', 'Staging', 'Production')).toEqual([
                'Build and submit to… · Staging',
                'Build and submit… · Production'
            ])
        })

        it.each<[string, string, string, string[]]>([
            [
                'differ at their end',
                'Production customers, Europe',
                'Production customers, Asia',
                ['Deploy · Production…rs, Europe', 'Deploy · Production…mers, Asia']
            ],
            [
                'differ only in the middle',
                'Production for retail customers of Europe',
                'Production for trade customers of Europe',
                ['Deploy · Productio…of Europe 1', 'Deploy · Productio…of Europe 2']
            ]
        ])('keeps apart two names too long to keep, which %s', (_how, staging, production, labels) => {
            expect(shipped('Deploy', staging, production)).toEqual(labels)
        })

        it('keeps apart two actions whose labels differ where they would be cut', () => {
            const labels = buttons((document) => {
                const [, ship] = document.actions

                document.actions = ['iOS', 'Android'].map((store) => ({
                    ...ship,
                    id: store.toLowerCase(),
                    label: `Send to the stores for ${store}`
                }))
            }).auto.map(({ label }) => label)

            expect(labels).toEqual([
                'Send to th…s for iOS · Staging',
                'Send to th…r Android · Staging',
                'Send to…for iOS · Production',
                'Send to…Android · Production'
            ])
        })

        it('holds every label to 30 characters, and never makes two alike', () => {
            for (const action of [1, 8, 9, 27, 30, 60])
                for (const name of [1, 10, 19, 20, 27, 30, 59]) {
                    const labels = shipped('a'.repeat(action), `${'e'.repeat(name)}1`, `${'e'.repeat(name)}2`)

                    expect(Math.max(...labels.map((label) => [...label].length))).toBeLessThanOrEqual(30)
                    expect(new Set(labels).size).toBe(2)
                }
        })
    })

    it('carries what the press is judged by', () => {
        const [first, , , last] = buttons().auto

        expect(first).toEqual({
            label: 'Wipe',
            style: 'danger',
            recommended: false,
            payload: {
                op: 'run',
                releaseId: release.id,
                releaseRevision: 3,
                actionId: 'wipe',
                environmentId: 'staging',
                rev: 7
            },
            url: null
        })
        expect(last?.payload).not.toHaveProperty('environmentId')
    })

    it('puts what the rules recommend first, as the primary button', () => {
        const recommended = buttons((document) => {
            document.rules = [
                rule('usual', { recommend: 'ship' }, { appliesTo: { environments: ['production'] } })
            ]
        }).auto

        expect(recommended.map(({ label, style, recommended }) => [label, style, recommended])).toEqual([
            ['Ship · Production', 'primary', true],
            ['Wipe', 'danger', false],
            ['Ship · Staging', 'default', false],
            ['Tell', 'default', false]
        ])
    })

    it('keeps a dangerous button’s style when it is the recommended one', () => {
        const [first] = buttons((document) => {
            document.rules = [rule('usual', { recommend: 'wipe' })]
        }).auto

        expect(first).toMatchObject({ label: 'Wipe', style: 'danger', recommended: true })
    })

    it.each(['hide', 'disable'])('offers no button for what a rule would %s', (outcome) => {
        expect(
            offered((document) => {
                document.rules = [rule('stop', { [outcome]: ['ship', 'tell'] })]
            })
        ).toEqual(['run wipe@staging'])
    })

    it('offers what a rule only warns of', () => {
        expect(offered((document) => (document.rules = [rule('mind', { warn: ['ship'] })]))).toHaveLength(4)
    })

    it('offers nothing a rule it cannot judge would have stopped', () => {
        expect(
            offered((document) => {
                document.rules = [
                    rule('broken', { disable: ['ship'] }, { when: 'release.fields.missing == "x"' })
                ]
            })
        ).toEqual(['run wipe@staging', 'run tell@-'])
    })

    it('offers nothing where its visibility, its release types or its statuses say no', () => {
        expect(
            offered((document) => {
                document.actions[0].availability.releaseStatuses = ['superseded']
                document.actions[1].availability.visibleWhen = 'environment.id != "staging"'
                document.releaseTypes.push({ ...document.releaseTypes[0], id: 'mobile', name: 'Mobile' })
                document.actions[2].availability.releaseTypes = ['mobile']
            })
        ).toEqual(['run ship@production'])
        expect(offered(undefined, { ...release, status: 'failed' })).toEqual([])
    })

    it.each<[string, (document: Record<string, any>) => void]>([
        [
            'the environment asks for approvals',
            (document) => (document.environments[0].policies = { approvals: { required: 1 } })
        ],
        ['the environment is protected', (document) => (document.environments[0].protected = true)],
        [
            'a rule asks for one',
            (document) => {
                document.rules = [
                    rule(
                        'two',
                        { requireApproval: ['ship'] },
                        { appliesTo: { environments: ['production'] } }
                    )
                ]
            }
        ],
        [
            // Fridays are no business day here, and a run may be asked for then.
            'it is outside business hours that ask for one',
            (document) => {
                document.environments[0].policies = {
                    businessHours: { days: { mon: [['09:00', '17:00']] }, outside: 'require_approval' }
                }
            }
        ]
    ])('asks for the run where %s', (_why, change) => {
        expect(offered(change)).toContain('request ship@production')
        expect(offered(change)).toContain('run ship@staging')
    })

    it('asks for the run of an action whose guards ask for approvals', () => {
        expect(
            offered((document) => (document.actions[0].guards = { approvals: { required: 2 } }))
        ).toContain('request tell@-')
    })

    it.each<[string, object]>([
        [
            'frozen',
            {
                freezeDates: [
                    {
                        id: 'year-end',
                        start: '2026-12-01T00:00:00Z',
                        end: '2026-12-20T00:00:00Z',
                        reason: 'Year end'
                    }
                ]
            }
        ],
        ['closed', { businessHours: { days: { mon: [['09:00', '17:00']] } } }]
    ])('offers an environment that is %s, which the press is refused for', (_state, policies) => {
        expect(offered((document) => (document.environments[0].policies = policies))).toContain(
            'run ship@production'
        )
    })

    it('offers nothing where the calendar cannot be read', () => {
        const config = configOf()
        // More dates than any configuration may hold.
        Object.assign(config.environments[0] as object, { policies: { freezeDates: Array(10_000) } })
        const { auto } = releaseButtons({
            deploymentRuns: [],
            release,
            config,
            project,
            now: NOW,
            revision: 7
        })

        expect(auto.map(({ label }) => label)).toEqual(['Wipe', 'Ship', 'Tell'])
    })

    describe('listed by hand in a template', () => {
        const { resolve } = buttons((document) => {
            document.rules = [rule('stop', { disable: ['wipe'] })]
        })
        const label = (item: Parameters<typeof resolve>[0]) => resolve(item)?.label

        it('is the button offered for that action and environment, whichever of the two ops it says', () => {
            expect(label({ op: 'run', actionId: 'ship', environmentId: 'production' })).toBe(
                'Ship · Production'
            )
            expect(label({ op: 'request', actionId: 'ship', environmentId: 'staging' })).toBe(
                'Ship · Staging'
            )
            expect(resolve({ op: 'request', actionId: 'ship', environmentId: 'staging' })?.payload?.op).toBe(
                'run'
            )
        })

        it('needs no environment where the action has no more than one', () => {
            expect(label({ op: 'run', actionId: 'tell' })).toBe('Tell')
            expect(label({ op: 'run', actionId: 'ship' })).toBeUndefined()
            expect(buttons().resolve({ op: 'run', actionId: 'wipe' })?.label).toBe('Wipe')
        })

        it('is left out where no such button is offered', () => {
            expect(label({ op: 'run', actionId: 'wipe', environmentId: 'staging' })).toBeUndefined()
            expect(label({ op: 'run', actionId: 'tell', environmentId: 'staging' })).toBeUndefined()
            expect(label({ op: 'run', actionId: 'gone' })).toBeUndefined()
            expect(label({ op: 'run' })).toBeUndefined()
            expect(label({ op: 'approve', actionId: 'tell' })).toBeUndefined()
        })
    })
})

describe('what a place offers', () => {
    const only = (id: string, visibleWhen: string) =>
        action(id, ['staging'], {
            availability: { releaseTypes: ['web'], environments: ['staging'], visibleWhen }
        })
    /** What the first place, staging, offers. */
    const inStaging = (change: (document: Record<string, any>) => void, work?: number) => {
        const config = configOf(change)
        const [staging] = releasePlaces({
            deploymentRuns: [],
            release,
            config,
            project,
            now: NOW,
            ...(work && { work: newWorkBudget(work) })
        })
        if (!staging) throw new Error('no place')

        return placeActions(config.actions, staging)
    }

    it('carries an action whose own condition cannot be evaluated, which a card has no button for', () => {
        const change = (document: Record<string, any>) => {
            document.actions = [
                only('wipe', 'has(release.pullRequests)'),
                only('ship', 'false'),
                action('tell', ['staging'])
            ]
        }

        expect(
            inStaging(change).map((found) => [found.action.id, found.unevaluable?.expressionError])
        ).toEqual([
            ['wipe', 'EXP-200'],
            ['tell', undefined]
        ])
        expect(buttons(change).auto.map(({ payload }) => payload?.actionId)).toEqual(['tell'])
    })

    it('says of a condition that found no room among the others that it was that', () => {
        const costly = `[${Array.from({ length: 100 }, (_, n) => n)}].all(n, n >= 0)`
        const found = inStaging((document) => {
            document.actions = [only('ship', costly), only('wipe', `${costly} && true`)]
        }, 1500)

        expect(found.map(({ unevaluable }) => unevaluable?.detail)).toEqual([undefined, TOO_MUCH_TOGETHER])
    })

    it('reads the calendars at the time given for them, and the conditions at now', () => {
        const window = {
            id: 'f',
            reason: 'Later',
            start: '2026-12-12T00:00:00Z',
            end: '2026-12-13T00:00:00Z'
        }
        const config = configOf((document) => {
            document.environments[1].policies = { freezeDates: [window] }
        })
        const calendarNow = new Date('2026-12-12T12:00:00Z')

        const [staging] = releasePlaces({
            deploymentRuns: [],
            release,
            config,
            project,
            now: NOW,
            calendarNow
        })

        expect(staging?.calendar.frozen).toBe(true)
        expect(staging?.context).toMatchObject({ now: NOW, environment: { frozen: true } })
    })
})
