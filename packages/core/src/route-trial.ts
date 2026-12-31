// SPDX-License-Identifier: Apache-2.0
// Where an event would go (04 §13.2), before it has happened: the routes are read as the server reads them,
// knowing of the event what was picked and what every such event holds, as if it happened now. A route whose
// answer hangs on anything else is said to depend on it: no value is guessed. What sending never has of an
// event is judged as sending judges it.

import type { CardEvent, ProjectConfig, RunStatus } from '@grantgate/config-model'
import {
    judgeNames,
    mentionedNames,
    nullRulesOutTrue,
    type PresenceOf,
    type WorkBudget
} from '@grantgate/expression'
import type { Words } from '@grantgate/words'
import { matchesActionTarget } from './action-rules.ts'
import {
    type CardProject,
    projectNamespace,
    RELEASE_EVENT_NULLS,
    releaseCardEvent,
    routeEvent,
    type UnknownNames
} from './release-card.ts'
import { actionIn, environmentNamespace, NOT_HELD, notifiedBy, OF_CALENDAR } from './run-card.ts'
import { newWorkBudget } from './work-budget.ts'

/** The events that read the routes, each with the statuses it is read with. */
export const TRIED_EVENTS = {
    'release.ready': ['ready'],
    'release.failed': ['failed'],
    'run.awaiting_approval': ['awaiting_approval'],
    'run.started': ['running'],
    'run.finished': ['succeeded', 'failed', 'timed_out', 'dispatch_failed', 'cancelled']
} as const satisfies Partial<Record<CardEvent, readonly (RunStatus | 'ready')[]>>

export type TriedEvent = keyof typeof TRIED_EVENTS

export interface RouteTrial {
    event: TriedEvent
    /** One of the event's in TRIED_EVENTS. */
    status: string
    releaseType: string
    /** Of a run event: null where its action has none. A release event has no environment. */
    environmentId: string | null
    /** Of a run event: whose run it is, for what its `notify` adds. Null: any that could run here. */
    actionId: string | null
}

/** `not_tried`: the trial's budget ran out before the route could be told. */
export type RouteTried = 'matched' | 'not_matched' | 'depends' | 'failed' | 'not_reached' | 'not_tried'

export interface RouteTrialResult {
    /** Every route, in the order they are read. */
    routes: Array<{ id: string; result: RouteTried; message?: string; words?: Words | undefined }>
    /** Who gets the card, as sending lists them; `sure` is false where that depends on what is not known. */
    channels: Array<{ id: string; sure: boolean; routes: string[]; default: boolean; actions: string[] }>
}

/** Stands in for the channels of one route read by itself. */
const PROBE = 'probe'

/** One route read by the code that routes, with nothing to fall back on. */
function probe(
    config: ProjectConfig,
    route: ProjectConfig['routing'][number],
    activation: Record<string, unknown>,
    unknown: UnknownNames,
    work: WorkBudget
) {
    const alone: ProjectConfig = {
        ...config,
        project: { ...config.project, defaultChannel: null },
        channels: [{ id: PROBE, kind: 'webhook', target: PROBE, locale: 'en' }],
        routing: [{ ...route, channels: [PROBE] }]
    }
    const { channels, failed } = routeEvent(alone, activation, unknown, work)

    return { matched: channels.length > 0, failed: failed[0] }
}

/**
 * What every event holds of a release, whatever the release (07 §4.8): no change list, and null or nothing for
 * what Grant does not record.
 */
const OF_EVERY_RELEASE = {
    changes: [],
    changesTruncated: false,
    changedPaths: [],
    pullRequests: [],
    ...RELEASE_EVENT_NULLS.release
}

/** What every event of its kind holds of its run: of one that has not started or ended, null. */
function ofEveryRun({ event, status }: RouteTrial) {
    const unstarted = event === 'run.awaiting_approval'
    const unended = unstarted || event === 'run.started'

    return {
        status,
        attempt: null,
        ...(unstarted && { startedAt: null, externalUrl: null }),
        ...(unended && { finishedAt: null, durationSeconds: null })
    }
}

/** What the event is known to hold, which of its names are not, and which of those sending never has. */
function known(config: ProjectConfig, trial: RouteTrial, now: Date) {
    const { event, status, releaseType } = trial
    const type = config.releaseTypes.find((each) => each.id === releaseType)
    const onRun = event !== releaseCardEvent('ready') && event !== releaseCardEvent('failed')
    const release: Record<string, unknown> = {
        ...OF_EVERY_RELEASE,
        type: releaseType,
        typeName: type?.name ?? releaseType,
        // What a run's release has become by then is not picked.
        ...(!onRun && { status })
    }
    const run: Record<string, unknown> = ofEveryRun(trial)
    const at = config.environments.findIndex((each) => each.id === trial.environmentId)
    const found = config.environments[at]
    const environment =
        onRun && found
            ? environmentNamespace(found, at, { environment: found, timezone: config.project.timezone }, now)
            : null
    const action = onRun && trial.actionId ? actionIn(config, trial.actionId) : undefined
    const namespace = {
        type: event,
        status,
        release,
        environment,
        action: action
            ? {
                  id: action.id,
                  label: action.label,
                  style: action.style,
                  executorKind: action.executor.kind
              }
            : onRun
              ? {}
              : null,
        run: onRun ? run : null,
        actor: onRun ? {} : null
    }
    const uncalendared = environment?.frozen === null
    const unknown: UnknownNames = ([root, part, key, field]) => {
        if (root !== 'event') return false
        if (part === undefined) return true
        if (part === 'type' || part === 'status') return false
        if (part === 'release') {
            // Of a commit, only that its message is not recorded is the same for every release.
            if (key === 'commit') return field !== 'message'

            return key === undefined || !Object.hasOwn(release, key)
        }
        // A release event holds each of the others as null, which is known.
        if (!onRun) return false
        if (part === 'environment') {
            return uncalendared && (key === undefined || OF_CALENDAR.includes(`${key}`))
        }
        if (part === 'run') return key === undefined || !Object.hasOwn(run, key)
        if (part === 'action') return !action

        return part === 'actor'
    }
    /** Of the names not known, those sending has of no event either (`routeRunEvent`). */
    const never: UnknownNames = (path) => {
        const [, part, key] = path
        if (!onRun || !unknown(path)) return false
        if (part === undefined) return true
        if (part === 'actor') return key === undefined || NOT_HELD.includes(`${key}`)

        return part === 'environment'
    }
    // Whose run it could be: the one picked, else every action that runs for what was picked.
    const runs = !onRun
        ? []
        : action
          ? [action]
          : config.actions.filter((each) =>
                each.availability.releaseStatuses.some((now) =>
                    matchesActionTarget(each, releaseType, now, trial.environmentId)
                )
            )

    return { namespace, unknown, never, runs, picked: Boolean(action) }
}

/**
 * Whether what is not picked could make `when` true: it mentions some of it that the real event has, and is not
 * ruled out by what that event never has, which fails whatever reads it, a map taken whole with it.
 */
function couldHang(when: string, unknown: UnknownNames, never: UnknownNames) {
    const mentioned = mentionedNames(when, 'routing.when')
    if (!mentioned.some(({ path }) => unknown(path) && !never(path))) return false
    const whole = new Set(
        mentioned.filter(({ path, asked }) => !asked && never(path)).map(({ path }) => path.join('.'))
    )
    const presence: PresenceOf = (path, length) => {
        const name = path.slice(0, length)

        return (name.length > 2 && never(name)) || whole.has(name.join('.')) ? 'refused' : 'always'
    }

    return judgeNames(when, 'routing.when', presence).canBeTrue
}

/** Where the event picked would go, judged within `work`, which all of it shares. */
export function tryRoutes(
    config: ProjectConfig,
    project: CardProject,
    trial: RouteTrial,
    now: Date,
    work: WorkBudget = newWorkBudget()
): RouteTrialResult {
    const { namespace, unknown, never, runs, picked } = known(config, trial, now)
    const activation = { event: namespace, project: projectNamespace(project, config), now }
    // First each route as sending reads it, up to one that surely ends the reading.
    let ended = false
    const read = config.routing.map((route) => {
        if (ended) return undefined
        const first = probe(config, route, activation, unknown, work)
        const failed = first.failed && !first.failed.together
        // Which error an engine keeps hangs on the order of the sides of `||` and `&&`: a failure says
        // nothing of the real event where what was not picked could make the condition true.
        const hangs = Boolean(failed) && couldHang(route.when, unknown, never)
        ended = Boolean(route.stop && (first.matched || (failed && !hangs)))

        return { ...first, hangs }
    })
    // Then, with what is left, which of those not matched could have been.
    const judged = config.routing.map((route, at): RouteTrialResult['routes'][number] => {
        const { id, when } = route
        const first = read[at]
        if (!first) return { id, result: 'not_reached' }
        if (first.failed?.together) return { id, result: 'not_tried' }
        if (first.failed) {
            return first.hangs
                ? { id, result: 'depends' }
                : {
                      id,
                      result: 'failed',
                      message: first.failed.message,
                      ...(first.failed.words && { words: first.failed.words })
                  }
        }
        if (first.matched) return { id, result: 'matched' }
        if (!couldHang(when, unknown, never) || nullRulesOutTrue(when, 'routing.when', activation)) {
            return { id, result: 'not_matched' }
        }
        // False whatever those names hold where the opposite is true without them.
        const opposite = probe(config, { ...route, when: `!(\n${when}\n)` }, activation, unknown, work)
        if (opposite.failed?.together) return { id, result: 'not_tried' }

        return { id, result: opposite.matched ? 'not_matched' : 'depends' }
    })
    const found = new Map<string, RouteTrialResult['channels'][number]>()
    const give = (id: string, sure: boolean) => {
        const channel = found.get(id) ?? { id, sure: false, routes: [], default: false, actions: [] }
        channel.sure ||= sure
        found.set(id, channel)

        return channel
    }
    let stopped: 'no' | 'maybe' | 'yes' = 'no'
    // What keeps the default channel out, and what may.
    let taken = false
    let open = false

    for (const [at, route] of config.routing.entries()) {
        const { id, result } = judged[at] as RouteTrialResult['routes'][number]
        const hangs = result === 'depends' || result === 'not_tried'

        if (result === 'matched' || hangs) {
            const sure = result === 'matched' && stopped === 'no'
            for (const channel of new Set(route.channels)) give(channel, sure).routes.push(id)
        }
        taken ||= result === 'matched' || result === 'failed'
        open ||= hangs
        if (route.stop && result !== 'not_matched' && result !== 'not_reached' && stopped !== 'yes') {
            stopped = hangs ? 'maybe' : 'yes'
        }
    }

    if (!taken && config.project.defaultChannel) give(config.project.defaultChannel, !open).default = true
    for (const action of runs) {
        for (const id of new Set(notifiedBy(action, trial.event))) give(id, picked).actions.push(action.id)
    }
    // What stands after a route that may end the reading may not be read.
    let cut = false
    const routes = judged.map((each, at): RouteTrialResult['routes'][number] => {
        const unsure = cut && (each.result === 'matched' || each.result === 'failed')
        cut ||=
            Boolean(config.routing[at]?.stop) && (each.result === 'depends' || each.result === 'not_tried')

        return unsure ? { id: each.id, result: 'depends' } : each
    })
    // One that is not there gets nothing.
    const there = new Set(config.channels.map((channel) => channel.id))

    return { routes, channels: [...found.values()].filter((channel) => there.has(channel.id)) }
}
