// SPDX-License-Identifier: Apache-2.0
// Trying the routes (04 §13.2): held to what the server does with an event that has happened.
import { RELEASE_STATUSES, RUN_STATUSES } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { releaseCardEvent, releaseEventNamespace, routeEvent } from './release-card.ts'
import { type RouteTrial, TRIED_EVENTS, tryRoutes } from './route-trial.ts'
import { at, type Change, configOf, factsOf, finished, release } from './run-card.fixtures.ts'
import { routeRunEvent, runCardPlacements } from './run-card.ts'
import { newWorkBudget } from './work-budget.ts'

const project = { id: '0193d1f2-0000-7000-8000-0000000000b1', slug: 'web', name: 'Web' }
type Route = { id?: string; when: string; channels?: string[]; stop?: boolean }
const routed = (routes: Route[], more: Change = () => {}) =>
    configOf((document) => {
        document.routing = routes.map((route, index) => ({ id: `r${index}`, channels: ['oncall'], ...route }))
        more(document)
    })
const trial = (more: Partial<RouteTrial> = {}): RouteTrial => ({
    event: 'run.finished',
    status: 'succeeded',
    releaseType: 'web',
    environmentId: 'production',
    actionId: null,
    ...more
})
const tried = (routes: Route[], more?: Partial<RouteTrial>) =>
    tryRoutes(routed(routes), project, trial(more), at('11:00'))
const results = (routes: Route[], more?: Partial<RouteTrial>) =>
    tried(routes, more).routes.map((route) => route.result)
/** The channels that are sure to get it, and those that may. */
const gets = (routes: Route[], more?: Partial<RouteTrial>) => {
    const { channels } = tried(routes, more)

    return {
        sure: channels.filter((each) => each.sure).map((each) => each.id),
        may: channels.filter((each) => !each.sure).map((each) => each.id)
    }
}

describe('trying where an event would go', () => {
    const known = [
        { when: "event.type == 'run.finished' && event.status == 'failed'", stop: true },
        { when: "event.environment.id == 'production' && event.environment.protected", channels: ['audit'] },
        { when: "event.release.type == 'web' && event.type.startsWith('release.')" },
        { when: "project.slug == 'web' && event.type == 'run.started'", channels: ['releases', 'audit'] }
    ]

    it.each(
        Object.entries(TRIED_EVENTS)
            .filter(([event]) => event.startsWith('run.'))
            .flatMap(([event, statuses]) => statuses.map((status) => [event, status] as const))
    )('sends %s (%s) where the server sends it', (event, status) => {
        const config = routed(known, (document) => {
            document.actions[0].notify = [{ channels: ['releases'], events: ['run.finished'] }]
        })
        const happened = factsOf({
            config,
            run: finished({
                status: status as 'succeeded',
                approvalsRequired: status === 'awaiting_approval' ? 1 : 0
            })
        })
        const facts = { ...happened, placement: { ...happened.placement, event, status } } as typeof happened
        const channels = tryRoutes(
            config,
            project,
            trial({ event: event as RouteTrial['event'], status, actionId: 'ship' }),
            facts.now
        ).channels

        expect(channels.every((each) => each.sure)).toBe(true)
        expect(channels.map((each) => each.id)).toEqual(routeRunEvent(facts).channels.map((each) => each.id))
    })

    it.each(['ready', 'failed'] as const)(
        'sends a release that is %s where the server sends it',
        (status) => {
            const config = routed(known)
            const event = `release.${status}` as const
            const namespace = releaseEventNamespace(release({ status }), config, event, [])
            const channels = tryRoutes(
                config,
                project,
                trial({ event, status, environmentId: null }),
                at('11:00')
            ).channels

            expect(channels.map((each) => each.id)).toEqual(
                routeEvent(config, { event: namespace, project: {}, now: at('11:00') }).channels.map(
                    (each) => each.id
                )
            )
        }
    )

    it('can be asked of every event a card is posted for, with every status it is read with', () => {
        const posted = [
            ...RELEASE_STATUSES.flatMap((status) => {
                const event = releaseCardEvent(status)

                return event ? [`${event} ${status}`] : []
            }),
            ...RUN_STATUSES.flatMap((status) =>
                [0, 1].flatMap((approvalsRequired) =>
                    [true, false].flatMap((sent) =>
                        runCardPlacements({ status, sent, approvalsRequired })
                            .filter((placement) => placement.posts)
                            .map((placement) => `${placement.event} ${placement.status}`)
                    )
                )
            )
        ]
        const asked = Object.entries(TRIED_EVENTS).flatMap(([event, statuses]) =>
            statuses.map((status) => `${event} ${status}`)
        )

        expect(asked.sort()).toEqual([...new Set(posted)].sort())
    })

    it('says which routes are read, and stops at one that says so', () => {
        const routes = [
            { when: "event.type == 'run.started'" },
            { when: 'true', stop: true },
            { when: 'true', channels: ['audit'] }
        ]

        expect(results(routes)).toEqual(['not_matched', 'matched', 'not_reached'])
        expect(tried(routes).channels).toEqual([
            { id: 'oncall', sure: true, routes: ['r1'], default: false, actions: [] }
        ])
    })

    it('gives the default channel where no route takes the event', () => {
        expect(tried([{ when: 'false' }]).channels).toEqual([
            { id: 'releases', sure: true, routes: [], default: true, actions: [] }
        ])
        expect(gets([{ when: 'true' }])).toEqual({ sure: ['oncall'], may: [] })
    })

    it.each([
        "event.actor.name == 'Ann'",
        'event.release.version.major > 1',
        "event.run.reason.contains('hotfix')",
        "event.action.id == 'ship'",
        "event.release.fields.track == 'canary' // the slow ones",
        // Where it has been deployed is the release’s own to say, which a made-up event has not.
        "event.release.deployments.production.status == 'succeeded'",
        'size(event.release.succeededEnvironments) > 0'
    ])('says %s depends on what the trial does not know', (when) => {
        expect(results([{ when }])).toEqual(['depends'])
        // Either channel may get it, the default one where the route turns out not to match.
        expect(gets([{ when }])).toEqual({ sure: [], may: ['oncall', 'releases'] })
    })

    it.each([
        "event.type == 'run.started' && event.actor.name == 'Ann'",
        "event.actor.name == 'Ann' && false",
        "event.environment.id == 'staging' && event.release.version.major > 1"
    ])('does not say %s depends, which nothing could make true', (when) => {
        expect(results([{ when }])).toEqual(['not_matched'])
    })

    it('says a route matched whatever is not known, where it would', () => {
        expect(results([{ when: "event.actor.name == 'Ann' || event.status == 'succeeded'" }])).toEqual([
            'matched'
        ])
    })

    it.each([
        ['||', "event.run.status == 'failed'", 'depends'],
        ['||', "event.action.id == 'rollback'", 'depends'],
        ['||', '1 / 0 == 1', 'depends'],
        ['&&', '1 / 0 == 1', 'depends'],
        ['&&', 'event.release.fields.missing == 1', 'depends'],
        ['&&', "event.run.status == 'failed'", 'not_matched']
    ])('answers the same whichever side of %s is %s', (op, other, result) => {
        const unpicked = "event.release.fields.track == 'canary'"
        const picked = { event: 'release.ready', status: 'ready', environmentId: null } as const

        for (const when of [`${unpicked} ${op} ${other}`, `${other} ${op} ${unpicked}`]) {
            const routes = [
                { when, stop: true },
                { when: 'true', channels: ['audit'] }
            ]
            // What may be so may end the reading: the next route is no surer than that.
            expect(results(routes, picked), when).toEqual([
                result,
                result === 'depends' ? 'depends' : 'matched'
            ])
            expect(gets(routes, picked), when).toEqual(
                result === 'depends' ? { sure: [], may: ['oncall', 'audit'] } : { sure: ['audit'], may: [] }
            )
        }
    })

    it('is not sure of what comes after a route that may stop', () => {
        const routes = [
            { when: "event.actor.name == 'Ann'", channels: ['audit'], stop: true },
            { when: 'true' }
        ]

        expect(results(routes)).toEqual(['depends', 'depends'])
        // Something takes it either way, so the default one does not.
        expect(gets(routes)).toEqual({ sure: [], may: ['audit', 'oncall'] })
    })

    it('is sure of what comes after a route that may match and does not stop', () => {
        const unsure = { when: "event.actor.name == 'Ann'", channels: ['audit'] }

        expect(results([unsure, { when: 'true' }])).toEqual(['depends', 'matched'])
        expect(results([{ ...unsure, stop: true }, { when: 'false' }, { when: 'true' }])).toEqual([
            'depends',
            'not_matched',
            'depends'
        ])
    })

    it('knows the action’s channels and what the action is, where the action is picked', () => {
        const config = routed([{ when: "event.action.id == 'ship'", channels: ['audit'] }], (document) => {
            document.actions[0].notify = [{ channels: ['oncall'], events: ['run.finished'] }]
        })
        const { routes, channels } = tryRoutes(config, project, trial({ actionId: 'ship' }), at('11:00'))

        expect(routes.map((route) => route.result)).toEqual(['matched'])
        expect(channels).toEqual([
            { id: 'audit', sure: true, routes: ['r0'], default: false, actions: [] },
            { id: 'oncall', sure: true, routes: [], default: false, actions: ['ship'] }
        ])
    })

    it('holds a release event to have no run, which is no failure', () => {
        const picked = { event: 'release.ready', status: 'ready', environmentId: 'production' } as const

        expect(results([{ when: "event.environment.id == 'production'" }], picked)).toEqual(['not_matched'])
        expect(results([{ when: "event.run.reason == 'x'" }], picked)).toEqual(['not_matched'])
        expect(results([{ when: "event.release.status == 'ready'" }], picked)).toEqual(['matched'])
    })

    it('carries what names why a route failed, unless something was taken out of the sentence', () => {
        const why = (pattern: string) =>
            tried([{ when: `event.release.tag.matches('${pattern}')` }]).routes[0]

        expect(why('(')).toMatchObject({
            result: 'failed',
            words: { id: 'EXP-130.regex_reason', params: { pattern: '(' } }
        })
        // A name would show what the sentence no longer does.
        const hidden = why(`ghp_${'a1B2'.repeat(9)}(`)
        expect(hidden).toMatchObject({ result: 'failed' })
        expect(hidden?.message).not.toContain('a1B2a1B2')
        expect(hidden).not.toHaveProperty('words')
    })

    it('says a route fails as it would, and then gives the default channel nothing', () => {
        const routes = [{ when: "event.release.type.matches('(')", stop: true }, { when: 'true' }]
        const { routes: read, channels } = tried(routes)

        expect(read).toMatchObject([{ result: 'failed' }, { result: 'not_reached' }])
        expect(read[0]?.message).toBeTruthy()
        expect(channels).toEqual([])
    })

    it('may give what any action that could run here names, where none is picked', () => {
        const config = routed([], (document) => {
            const [ship] = document.actions
            document.actions = [
                { ...ship, notify: [{ channels: ['oncall', 'oncall'], events: ['run.finished'] }] },
                {
                    ...ship,
                    id: 'undo',
                    notify: [{ channels: ['oncall', 'audit'], events: ['run.finished'] }]
                },
                {
                    ...ship,
                    id: 'elsewhere',
                    availability: { releaseTypes: ['web'], environments: [] },
                    notify: [{ channels: ['releases'], events: ['run.finished'] }]
                }
            ]
            document.project.defaultChannel = null
        })
        const channels = (more: Partial<RouteTrial>) =>
            tryRoutes(config, project, trial(more), at('11:00')).channels

        expect(channels({})).toEqual([
            { id: 'oncall', sure: false, routes: [], default: false, actions: ['ship', 'undo'] },
            { id: 'audit', sure: false, routes: [], default: false, actions: ['undo'] }
        ])
        // The one with no environment runs only where none is.
        expect(channels({ environmentId: null }).map((each) => each.id)).toEqual(['releases'])
        expect(channels({ event: 'run.started', status: 'running' })).toEqual([])
        expect(channels({ event: 'release.ready', status: 'ready', environmentId: null })).toEqual([])
    })

    it('names a route once where it names a channel twice', () => {
        expect(tried([{ when: 'true', channels: ['oncall', 'oncall'] }]).channels).toMatchObject([
            { id: 'oncall', routes: ['r0'] }
        ])
    })

    it.each([
        "'ops' in event.actor.groups",
        "'admin' in event.actor.roles",
        "event.actor.orgRole == 'admin'",
        'size(event.actor) > 0',
        "event.actor.name == 'Ann' && 'ops' in event.actor.groups",
        'size(event.release.changes) > 0',
        'event.release.changesTruncated',
        'event.release.commit.message != null',
        'size(event.release.pullRequests) > 0',
        'event.run.attempt != null'
    ])('judges %s as sending does, and does not say it depends', (when) => {
        const config = routed([{ when }])
        const sent = routeRunEvent(factsOf({ config, run: finished() }))
        const { routes, channels } = tryRoutes(config, project, trial(), at('11:00'))

        expect(routes[0]?.result).toBe(sent.failed.length ? 'failed' : 'not_matched')
        expect(channels.filter((each) => each.sure).map((each) => each.id)).toEqual(
            sent.channels.map((each) => each.id)
        )
    })

    it('says which routes it could not try once its budget is out', () => {
        const heavy =
            '[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].all(a, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].all(b, a + b < 100))'
        const config = routed([{ when: heavy }, { when: heavy, stop: true }, { when: 'false' }])
        const { routes, channels } = tryRoutes(config, project, trial(), at('11:00'), newWorkBudget(2500))

        expect(routes.map((route) => route.result)).toEqual(['matched', 'not_tried', 'not_tried'])
        expect(channels).toMatchObject([{ id: 'oncall', sure: true, routes: ['r0', 'r1', 'r2'] }])
    })

    it('leaves out a channel the project does not have', () => {
        expect(gets([{ when: 'true', channels: ['gone', 'oncall'] }])).toEqual({ sure: ['oncall'], may: [] })
    })
})
