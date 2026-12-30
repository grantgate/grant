// SPDX-License-Identifier: Apache-2.0
// Every name an event has, asked of the trial and of sending (07 §4.8). Two events that share only what the
// trial picks stand for the real one: the trial may say "depends" of a name only where they can differ.
import { describe, expect, it } from 'vitest'
import { projectNamespace, releaseEventNamespace, routeEvent } from './release-card.ts'
import { type RouteTrial, TRIED_EVENTS, type TriedEvent, tryRoutes } from './route-trial.ts'
import {
    alice,
    approval,
    at,
    configOf,
    factsOf,
    finished,
    people,
    release,
    run
} from './run-card.fixtures.ts'
import { routeRunEvent, runEventNamespace } from './run-card.ts'

const project = { id: '0193d1f2-0000-7000-8000-0000000000b1', slug: 'web', name: 'Web' }
const NOW = at('11:00')
const carol = { id: 'u-carol', name: 'Carol', email: 'carol@acme.test' }
const dan = { id: 'u-dan', name: 'Dan', email: 'dan@acme.test' }

const routed = (when: string) =>
    configOf((document) => {
        const [ship] = document.actions
        document.actions = [
            ship,
            {
                ...ship,
                id: 'undo',
                label: 'Roll back',
                style: 'danger',
                executor: { kind: 'eas.workflow', config: {} }
            }
        ]
        document.routing = [{ id: 'asked', when, channels: ['oncall'] }]
    })

/** One event of each, and another that shares with it only what a trial picks. */
const releases = [
    release({ url: 'https://git.example.com/a', buildUrl: 'https://ci.example.com/a' }),
    release({
        id: '0193d1f2-0000-7000-8000-0000000000e2',
        tag: 'nightly',
        version: { scheme: 'none', raw: 'nightly', prerelease: ['rc'], build: ['5'] },
        commitSha: 'f'.repeat(40),
        ref: 'refs/heads/next',
        url: 'https://git.example.com/b',
        buildUrl: 'https://ci.example.com/b',
        source: 'manual',
        fields: { image: 'ghcr.io/acme/web:2', track: 'canary' },
        authors: [{ name: 'Ann', login: 'ann', email: null, commits: 2 }],
        revision: 2,
        createdAt: at('08:00')
    } as never)
]

/** One of the two has been to production, which a trial cannot pick. */
const deploymentRunsOf = ({ id, revision }: ReturnType<typeof release>, which: 0 | 1) =>
    which === 0
        ? []
        : [
              {
                  releaseId: id,
                  environmentId: 'production',
                  actionId: 'ship',
                  releaseRevision: revision,
                  number: 3,
                  status: 'succeeded' as const,
                  finishedAt: at('09:00')
              }
          ]

function sent(config: ReturnType<typeof routed>, event: TriedEvent, status: string, which: 0 | 1) {
    const before = releases[which] as ReturnType<typeof release>
    const deploymentRuns = deploymentRunsOf(before, which)
    if (event.startsWith('release.')) {
        const holds = { ...before, status: status as 'ready' }
        const namespace = releaseEventNamespace(holds, config, event, deploymentRuns)
        const activation = { event: namespace, project: projectNamespace(project, config), now: NOW }

        return { namespace, routed: routeEvent(config, activation) }
    }
    const other = which === 1
    const made = (status === 'awaiting_approval' ? run : finished)({
        status: status as 'succeeded',
        approvalsRequired: status === 'awaiting_approval' ? 1 : 0,
        ...(other && {
            id: '0193d1f2-0000-7000-8000-0000000000f2',
            number: 8,
            actionId: 'undo',
            source: 'chat',
            reason: 'Weekly',
            releaseRevision: 2,
            ...(status !== 'awaiting_approval' && {
                startedAt: at('10:20'),
                finishedAt: at('10:30'),
                externalUrl: 'https://ci.example.com/runs/2'
            })
        })
    })
    const facts = factsOf({
        config,
        run: made,
        deploymentRuns,
        release: { ...before, status: other ? 'superseded' : 'ready' },
        people: other
            ? people({ requester: carol, decisions: [approval(dan)] })
            : people({ requester: alice })
    })
    const asked = { ...facts, now: NOW, placement: { ...facts.placement, event, status } } as typeof facts

    return { namespace: runEventNamespace(asked, true), routed: routeRunEvent(asked) }
}

/** Every name under `value`, itself included: a list is taken whole. */
function namesOf(value: unknown, path: string[]): string[][] {
    const map = value?.constructor === Object

    return [
        path,
        ...(map ? Object.entries(value as object).flatMap(([k, v]) => namesOf(v, [...path, k])) : [])
    ]
}
/** As two values are compared: a run's number is a bigint, a time a date. */
const written = (value: unknown) =>
    JSON.stringify(value, (_, each) => (typeof each === 'bigint' ? `${each}n` : each))
const valueAt = (value: unknown, [, ...path]: readonly string[]) =>
    path.reduce<unknown>((holder, key) => (holder as Record<string, unknown> | null)?.[key], value)

const cases = Object.entries(TRIED_EVENTS).flatMap(([event, statuses]) =>
    statuses.map((status) => [event as TriedEvent, status as string] as const)
)
/** The names of every kind of event, asked of every kind: one has no run, another does. */
const paths = [
    ...new Set(
        cases.flatMap(([event, status]) =>
            [0, 1].flatMap((which) =>
                namesOf(sent(routed('true'), event, status, which as 0 | 1).namespace, ['event']).map(
                    (path) => path.join('.')
                )
            )
        )
    )
].sort()

describe('every name an event has', () => {
    it('is many, and reaches into each part', () => {
        expect(paths.length).toBeGreaterThan(70)
        expect(paths).toEqual(
            expect.arrayContaining([
                'event.actor.roles',
                'event.environment.frozen',
                'event.release.deployments.production.status',
                'event.run.approvedBy'
            ])
        )
    })

    it.each(cases)('is judged of %s (%s) as sending can judge it', (event, status) => {
        const trial: RouteTrial = {
            event,
            status,
            releaseType: 'web',
            environmentId: event.startsWith('run.') ? 'production' : null,
            actionId: null
        }
        const wrong: string[] = []

        for (const name of paths) {
            const config = routed(`${name} == ${name}`)
            const [one, two] = ([0, 1] as const).map((which) => sent(config, event, status, which))
            if (!one || !two) throw new Error('two events')
            const outcome = ({ routed }: typeof one) =>
                routed.failed.length
                    ? 'failed'
                    : routed.channels.some((c) => c.id === 'oncall')
                      ? 'matched'
                      : 'not_matched'
            const path = name.split('.')
            const same =
                outcome(one) === outcome(two) &&
                (outcome(one) !== 'matched' ||
                    written(valueAt(one.namespace, path)) === written(valueAt(two.namespace, path)))
            const expected = same ? outcome(one) : 'depends'
            const said = tryRoutes(config, project, trial, NOW).routes[0]?.result
            if (said !== expected) wrong.push(`${name}: sending ${expected}, trial ${said}`)
        }

        expect(wrong).toEqual([])
    })
})
