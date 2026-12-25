// SPDX-License-Identifier: Apache-2.0
// What a route may not do with a name of a run that is not known: match where some value of it would not.

import type { ProjectConfig } from '@grantgate/config-model'
import { evaluateCondition } from '@grantgate/expression'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { projectNamespace } from './release-card.ts'
import { configOf, factsOf, finished, people, release } from './run-card.fixtures.ts'
import { routeRunEvent, runEventNamespace } from './run-card.ts'

/** Property tests run thousands of cases; a busy CI runner needs more than the default 5 s. */
const PROPERTY_TIMEOUT = 60_000

/** The values each name that is not known here could hold. */
const HIDDEN: Array<[string[], unknown[]]> = [
    [
        ['actor', 'orgRole'],
        [null, 'owner', 'member']
    ],
    [
        ['actor', 'roles'],
        [[], ['admin'], ['viewer', 'admin']]
    ],
    [
        ['actor', 'groups'],
        [[], ['ops']]
    ],
    [
        ['release', 'url'],
        [null, 'https://acme.test/notes']
    ],
    [
        ['release', 'commit', 'sha'],
        [null, 'abc']
    ],
    [
        ['run', 'approvedBy'],
        [[], [{ name: 'Bob', email: 'bob@acme.test' }], [{ name: null, email: null }]]
    ],
    [
        ['environment', 'frozen'],
        [true, false]
    ],
    [
        ['environment', 'freezeReason'],
        [null, 'audit']
    ]
]

/** Atoms over what is known and what is not, asking, reading and taking whole. */
const ATOMS = [
    "event.status == 'succeeded'",
    "event.status == 'failed'",
    "event.release.tag == 'v1.4.2'",
    "event.run.reason.contains('Hotfix')",
    'has(event.run.reason)',
    'has(event.actor.name)',
    'event.actor != null',
    "'tag' in event.release",
    "event.actor.orgRole == 'owner'",
    'event.actor.orgRole == null',
    'has(event.actor.orgRole)',
    "'orgRole' in event.actor",
    "'admin' in event.actor.roles",
    'has(event.actor.roles)',
    "'roles' in event.actor",
    "event.actor.roles.all(r, r != 'admin')",
    'size(event.actor.roles) == 0',
    "event.actor.groups.exists(g, g == 'ops')",
    'event.release.url == null',
    'has(event.release.url)',
    "event.release.commit.sha == 'abc'",
    'event.release.commit != null',
    'event.run.approvedBy.size() > 0',
    "event.run.approvedBy.exists(p, p.name == 'Bob')",
    'has(event.run.approvedBy)',
    'event.environment.frozen == true',
    'event.environment.freezeReason == null',
    '[event.actor].size() > 0',
    '[event].size() > 0',
    'size(event.actor) > 2'
]

const atom = fc
    .tuple(fc.boolean(), fc.constantFrom(...ATOMS))
    .map(([negated, written]) => (negated ? `!(${written})` : written))

/** Mostly pairs: where one side settles the answer, the other is easiest to lose. */
const condition = fc.letrec<{ node: string }>((tie) => {
    const pair = (side: fc.Arbitrary<string>) =>
        fc.tuple(side, fc.constantFrom('||', '&&'), side).map(([a, joined, b]) => `(${a} ${joined} ${b})`)

    return {
        node: fc.oneof(
            { depthSize: 'small', withCrossShrink: true },
            atom,
            pair(atom),
            pair(tie('node')),
            tie('node').map((a) => `!(${a})`),
            fc.tuple(tie('node'), tie('node'), tie('node')).map(([a, b, c]) => `(${a} ? ${b} : ${c})`),
            tie('node').map((a) => `[1].exists(i, ${a})`)
        )
    }
}).node

/** The release built again since the run, and a calendar that cannot be read: much is not known. */
function setting() {
    const config = configOf((document) => {
        document.routing = [{ id: 'r0', when: 'true', channels: ['oncall'] }]
    })
    Object.assign(config.environments[0] as object, { policies: { freezeDates: Array(10_000) } })
    const facts = factsOf({
        run: finished(),
        config,
        people: people(),
        release: release({ revision: 2 })
    })
    const event = runEventNamespace(facts, true)
    const activation = { event, project: projectNamespace(facts.project, config), now: facts.now }

    return { config, facts, activation }
}

function put(activation: object, path: string[], value: unknown): object {
    const [key, ...rest] = path as [string, ...string[]]
    const under = (activation as Record<string, unknown>)[key]

    return { ...activation, [key]: rest.length === 0 ? value : put(under as object, rest, value) }
}

describe('a route that reads what is not known of a run', () => {
    it(
        'matches only where it is true whatever those names hold',
        () => {
            const { config, facts, activation } = setting()
            const matches = (when: string) => {
                ;(config as ProjectConfig).routing[0] = { id: 'r0', when, channels: ['oncall'], stop: false }

                return routeRunEvent(facts).channels.some(({ id }) => id === 'oncall')
            }
            let matched = 0

            fc.assert(
                fc.property(
                    condition,
                    fc.array(fc.tuple(...HIDDEN.map(([, values]) => fc.constantFrom(...values))), {
                        minLength: 12,
                        maxLength: 12
                    }),
                    (when, draws) => {
                        if (!matches(when)) return
                        matched++

                        for (const draw of draws) {
                            const filled = HIDDEN.reduce<object>(
                                (scope, [path], at) => put(scope, ['event', ...path], draw[at]),
                                activation
                            )
                            const values = JSON.stringify(draw)

                            expect(evaluateCondition(when, filled as never, 'routing.when'), values).toBe(
                                true
                            )
                        }
                    }
                ),
                { numRuns: 6000, seed: 20261225 }
            )
            // It says something only if routes do match.
            expect(matched).toBeGreaterThan(600)
        },
        PROPERTY_TIMEOUT
    )
})
