// SPDX-License-Identifier: Apache-2.0
// The places of a release share what was answered of conditions that read no environment. These hold that
// against asking every condition of every place, with nothing shared.

import { parseConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import { describe, expect, it, vi } from 'vitest'
import { actionAvailability, evaluateActionRules, offeredEffects } from './action-rules.ts'
import type { ReleaseRecord } from './ports.ts'
import { releaseButtons, releasePlaces } from './release-actions.ts'

/** Each condition that was put to the engine. */
const asked = vi.hoisted((): string[] => [])

vi.mock('@grantgate/expression', async (original) => {
    const real = await original<typeof import('@grantgate/expression')>()

    return {
        ...real,
        evaluateCondition: (...given: Parameters<typeof real.evaluateCondition>) => {
            asked.push(given[0])

            return real.evaluateCondition(...given)
        },
        conditionsOn: (...given: Parameters<typeof real.conditionsOn>) => {
            const holds = real.conditionsOn(...given)

            return (source: string) => {
                asked.push(source)

                return holds(source)
            }
        }
    }
})

/** A Friday, inside a freeze of staging and outside the hours of production. */
const NOW = new Date('2026-12-11T11:00:00Z')

/** What differs from one environment to the next, read in every way a condition can. */
const OF_THE_ENVIRONMENT = [
    'environment.id == "production"',
    'environment["id"] == "qa"',
    '[environment].exists(e, e.protected)',
    '["dev", "staging"].exists(id, id == environment.id)',
    'environment.order > 1',
    'environment.frozen',
    'environment.withinBusinessHours',
    'environment.name.startsWith(release.commit.message)'
]
/** What is the same in all of them, some of which cannot be answered. */
const OF_THE_RELEASE = [
    'release.tag.startsWith("v1")',
    'release.version.major >= 2',
    'project.slug == "web"',
    'now > timestamp("2026-01-01T00:00:00Z")',
    'release.commit.message == ""',
    'release.version.prerelease.startsWith("rc")',
    '1 / 0 == 1',
    'release.tag == "environment"'
]
const ATOMS = [...OF_THE_ENVIRONMENT, ...OF_THE_RELEASE]
/** Every atom beside every other, both ways round: `&&` and `||` pass over a failure in either place. */
const PAIRS = ATOMS.flatMap((left) =>
    ATOMS.flatMap((right) => [`${left} && ${right}`, `${left} || !(${right})`])
)

const rule = (when: string, n: number, more: object = {}) => ({
    id: `r${n}`,
    name: `R${n}`,
    when,
    // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then` (03 §9)
    then: [{ warn: ['ship'] }, { disable: ['wipe'] }, { recommend: 'tell' }, { requireApproval: ['ship'] }][
        n % 4
    ],
    reason: 'In {{ environment.name }}',
    ...more
})
const action = (id: string, visibleWhen: string | null, environments: string[]) => ({
    id,
    label: id,
    availability: { releaseTypes: ['web'], environments, visibleWhen },
    executor: { kind: 'manual.checklist', config: {} },
    result: { mode: 'manual' },
    inputs: []
})

const EVERYWHERE = ['dev', 'qa', 'staging', 'production']

function configOf(rules: object[], actions: object[]) {
    const parsed = parseConfig({
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web' },
        environments: [
            { id: 'dev', name: 'Dev', order: 1 },
            { id: 'qa', name: 'QA', order: 2, protected: true },
            {
                id: 'staging',
                name: 'Staging',
                order: 3,
                policies: {
                    freezeDates: [
                        {
                            id: 'f',
                            start: '2026-12-11T00:00:00Z',
                            end: '2026-12-12T00:00:00Z',
                            reason: 'Audit'
                        }
                    ]
                }
            },
            {
                id: 'production',
                name: 'Production',
                order: 4,
                protected: true,
                policies: { businessHours: { days: { mon: [['09:00', '17:00']] } } }
            }
        ],
        releaseTypes: [
            {
                id: 'web',
                name: 'Web',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } }
            }
        ],
        actions,
        rules
    })

    if (!parsed.config) throw new Error(JSON.stringify(parsed.issues))

    return parsed.config
}

const release = {
    id: '0193d1f2-0000-7000-8000-0000000000e1',
    releaseTypeId: 'web',
    tag: 'v1.2.0',
    version: { scheme: 'semver', raw: '1.2.0', major: 1, minor: 2, patch: 0, prerelease: [], build: [] },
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

const placesOf = (config: ReturnType<typeof configOf>) =>
    releasePlaces({ deploymentRuns: [], release, config, project, now: NOW })

/** What every place says of its rules and actions, with what it shares and with nothing shared. */
function both(config: ReturnType<typeof configOf>) {
    const places = placesOf(config)

    return {
        shared: places.map(({ context, rules, asking }) => ({
            rules,
            available: config.actions.map((each) => actionAvailability(each, context, asking)),
            offered: config.actions.map((each) => offeredEffects(each, context, rules, asking))
        })),
        straight: places.map(({ context }) => {
            const rules = evaluateActionRules(config.rules, context)

            return {
                rules,
                available: config.actions.map((each) => actionAvailability(each, context)),
                offered: config.actions.map((each) => offeredEffects(each, context, rules))
            }
        })
    }
}

const chunks = <Item>(items: Item[], size: number) =>
    Array.from({ length: Math.ceil(items.length / size) }, (_, at) => items.slice(at * size, (at + 1) * size))

describe('what the places of a release share', () => {
    const plain = [
        action('ship', null, EVERYWHERE),
        action('wipe', null, EVERYWHERE),
        action('tell', null, [])
    ]

    // Slow by nature: every pair of atoms, asked of each place both ways. A busy runner takes over 2 s.
    it('answers every rule as asking it of each place does', () => {
        const seen = new Set<string>()

        for (const whens of chunks(PAIRS, 100)) {
            const { shared, straight } = both(
                configOf(
                    whens.map((when, n) => rule(when, n)),
                    plain
                )
            )

            expect(shared).toEqual(straight)

            for (const { rules } of straight) {
                for (const each of rules.applied) seen.add(each.expressionError ?? 'held')
            }
        }
        // Rules that hold and rules that fail are both among them.
        expect([...seen]).toEqual(expect.arrayContaining(['held', 'EXP-200']))
    }, 30_000)

    it('answers every action condition as asking it of each place does, each action for itself', () => {
        const own = 'action.id == "a1" && release.tag.startsWith("v")'
        const actions = [
            // The same words say yes of one action and no of the other.
            action('a0', own, EVERYWHERE),
            action('a1', own, EVERYWHERE),
            ...ATOMS.map((when, n) => action(`atom-${n}`, when, n % 3 === 0 ? [] : EVERYWHERE))
        ]
        const { shared, straight } = both(configOf([], actions))

        expect(shared).toEqual(straight)
        expect(straight[0]?.available.slice(0, 2).map(({ visible }) => visible)).toEqual([false, true])
    })

    it('keeps rules to the environments they name, and writes each reason for its own', () => {
        const rules = [
            rule('release.tag.startsWith("v1")', 0, { appliesTo: { environments: ['qa', 'production'] } }),
            rule('release.tag.startsWith("v1")', 1),
            rule('release.version.prerelease.startsWith("rc")', 2, {
                appliesTo: { environments: ['staging'] }
            })
        ]
        const { shared, straight } = both(configOf(rules, plain))

        expect(shared).toEqual(straight)
        expect(shared.map(({ rules: judged }) => judged.applied.map(({ reason }) => reason))).toMatchObject([
            ['In Dev'],
            ['In QA', 'In QA'],
            ['In Staging', 'Rule could not be evaluated: R2'],
            ['In Production', 'In Production'],
            // No environment to write, for the actions that have none.
            expect.any(Array)
        ])
    })

    it('asks a condition that reads no environment once, and any other of every place', () => {
        const free = 'release.tag.startsWith("v1")'
        const failing = '1 / 0 == 1'
        const named = 'release.tag == "environment"'
        const bound = 'environment.id == "qa"'
        const seen = 'release.version.major >= 1'
        const config = configOf(
            [free, free, failing, named, bound].map((when, n) => rule(when, n)),
            [action('ship', seen, EVERYWHERE), action('wipe', seen, EVERYWHERE)]
        )
        asked.length = 0

        const places = placesOf(config)
        releaseButtons({ deploymentRuns: [], release, config, project, now: NOW, revision: 1, places })

        const times = (source: string) => asked.filter((each) => each === source).length
        expect(places).toHaveLength(4)
        expect([free, failing].map(times)).toEqual([1, 1])
        // Once for each action that has the condition.
        expect(times(seen)).toBe(2)
        // The word alone is enough to ask every time.
        expect([named, bound].map(times)).toEqual([4, 4])
    })

    it('asks an action’s condition that reads the environment once at each place, whoever asks', () => {
        const where = 'environment.id != "x"'
        const config = configOf([], [action('ship', where, EVERYWHERE)])
        const ship = config.actions[0] as (typeof config.actions)[number]
        asked.length = 0

        const places = placesOf(config)
        // As a card's recommendations do, ahead of its buttons.
        for (const { context, asking } of places) actionAvailability(ship, context, asking)
        releaseButtons({ deploymentRuns: [], release, config, project, now: NOW, revision: 1, places })

        expect(asked.filter((each) => each === where)).toHaveLength(places.length)
    })

    it('shares nothing between one reading of the places and the next', () => {
        const config = configOf([rule('release.tag.startsWith("v1")', 0)], plain)
        asked.length = 0

        const [first] = placesOf(config)
        const [second] = placesOf(config)

        expect(asked).toHaveLength(2)
        expect(first?.asking.shared).not.toBe(second?.asking.shared)
        expect(first?.asking.work).not.toBe(second?.asking.work)
    })

    it('gives the same buttons with the places handed in as without', () => {
        const config = configOf(
            PAIRS.slice(0, 100).map((when, n) => rule(when, n)),
            [...plain, action('seen', 'release.version.major >= 1', EVERYWHERE)]
        )
        const made = (places?: ReturnType<typeof placesOf>) =>
            releaseButtons({
                deploymentRuns: [],
                release,
                config,
                project,
                now: NOW,
                revision: 1,
                ...(places && { places })
            }).auto

        expect(made(placesOf(config))).toEqual(made())
    })
})
