// SPDX-License-Identifier: Apache-2.0
// A run on chat cards (.plan/08 §6–§7): which cards show it as it stands, what its event holds (07 §4) and
// which channels that goes to (03 D-03.6). Pure: the job that posts it reads and writes through ports.
//
// A run that waits for approval has a card of its own, so that another run's news does not replace the one
// card someone has to act on. What became of a run that was or may have been sent is on its release's card.
// One that never was changes only its approval card: the release can still be deployed. A run that failed
// before it was sent and asked nobody has no such card, so its release's card says that it failed.

import type { CardEvent, ProjectConfig, RunStatus } from '@grantgate/config-model'
import type { WorkBudget } from '@grantgate/expression'
import { calendarAt } from './calendar.ts'
import { cardLink, cardText } from './card-values.ts'
import type { DeploymentRun } from './deployments.ts'
import type { ReleaseRecord, RunResult } from './ports.ts'
import {
    type CardProject,
    cardReleaseNamespace,
    grantPage,
    inEvent,
    projectNamespace,
    type RoutedChannels,
    releaseCardKey,
    releaseNamespace,
    routeEvent,
    type UnknownNames
} from './release-card.ts'
import { parseVersion } from './release-version.ts'
import type { ReportedWords } from './run-callback.ts'
import { finishedRunCardTiming } from './run-card-timing.ts'
import type { RunReleaseSnapshot } from './run-release-snapshot.ts'

/** The card of a run that asked for approval. */
export const runCardKey = (runId: string) => `run:${runId}`

/**
 * Whether the release has been built again since a run of `releaseRevision` was admitted, or is being built
 * again: the release's card is then about that build, and news of the run is told on a card of the run's own.
 */
export const builtAgain = (
    release: Pick<ReleaseRecord, 'revision' | 'status' | 'buildPending'>,
    releaseRevision: number
) => release.revision !== releaseRevision || release.status === 'building' || release.buildPending

/** The job that shows a run as it stands on its cards. Its payload names the run. */
export const RUN_CARD_JOB = 'notify.run_card'

/** Behind every other job, so that a release's card never waits on the cards of runs. */
export const RUN_CARD_PRIORITY = -1

export interface CardPerson {
    /** Grant's user id; null when Grant no longer has the person. */
    id: string | null
    name: string | null
    /** An address the person has proved is theirs, and no other. */
    email: string | null
}

export interface CardDecision extends CardPerson {
    decision: 'approved' | 'rejected'
    at: Date
    /** Whether it still counts: its approver may approve this run now. */
    counts: boolean
}

export interface RunCardRun {
    id: string
    number: number
    status: RunStatus
    /** Where it was asked from, such as `web`. */
    source: string
    actionId: string
    environmentId: string | null
    /** The release revision the run was admitted on. */
    releaseRevision: number
    reason: string | null
    approvalsRequired: number
    /** Whether it ever had its approvals and was queued, which its status does not say once it has ended. */
    queued: boolean
    expiresAt: Date | null
    /** Whether it was, or may have been, sent to what runs it: see `runWasSent`. */
    sent: boolean
    /** Where it runs at the provider (`externalRef.url`). */
    externalUrl: string | null
    result: RunResult | null
    startedAt: Date | null
    finishedAt: Date | null
}

export interface RunCardPeople {
    requester: CardPerson | null
    /** The standard approvals and rejections, oldest first. */
    decisions: CardDecision[]
    /** Who cancelled it, or finished it by hand; null when a person did not end it. */
    endedBy: CardPerson | null
}

/**
 * Whether a run that ended was, or may have been, sent. The dispatch claim stores the run token's hash before
 * it calls the provider, and it is cleared when nothing was sent; a checklist and a workflow's report record a
 * start. The rerun policy judges the same way.
 */
export const runWasSent = (run: { callbackTokenHash: string | null; startedAt: Date | null }) =>
    run.callbackTokenHash !== null || run.startedAt !== null

export interface RunCardPlacement {
    /** `approval`: the run's own card (`runCardKey`); `release`: the card of its release. */
    card: 'approval' | 'release'
    event: Extract<CardEvent, 'run.awaiting_approval' | 'run.started' | 'run.finished'>
    /** What the card's status says: an approval card stays at how the approval ended. */
    status: RunStatus
    /** False: a card that is there is updated, and none is posted for this. */
    posts: boolean
}

export const cardKeyOf = (placement: RunCardPlacement, run: { id: string }, releaseId: string) =>
    placement.card === 'approval' ? runCardKey(run.id) : releaseCardKey(releaseId)

/** The cards a run's present state is shown on. */
export function runCardPlacements(
    run: Pick<RunCardRun, 'status' | 'sent' | 'approvalsRequired'>
): RunCardPlacement[] {
    const asked = run.approvalsRequired > 0
    const approval = (status: RunStatus, posts = false): RunCardPlacement[] =>
        asked ? [{ card: 'approval', event: 'run.awaiting_approval', status, posts }] : []
    const release = (event: 'run.started' | 'run.finished'): RunCardPlacement[] => [
        { card: 'release', event, status: run.status, posts: true }
    ]

    switch (run.status) {
        case 'awaiting_approval':
            return approval(run.status, true)
        case 'queued':
            return approval('queued')
        case 'running':
            return [...approval('queued'), ...release('run.started')]
        case 'succeeded':
        case 'failed':
        case 'timed_out':
            return [...approval('queued'), ...release('run.finished')]
        case 'dispatch_failed':
            if (run.sent) return [...approval('queued'), ...release('run.finished')]
            return asked ? approval(run.status) : release('run.finished')
        case 'cancelled':
            return run.sent ? [...approval('queued'), ...release('run.finished')] : approval(run.status)
        case 'rejected':
        case 'expired':
            return approval(run.status)
        // Nothing writes these yet.
        case 'created':
        case 'blocked':
            return []
    }
}

export interface RunCardFacts {
    run: RunCardRun
    placement: RunCardPlacement
    people: RunCardPeople
    release: ReleaseRecord
    /** What the run kept of its release when it was admitted; absent for a run made before that was kept. */
    snapshot?: RunReleaseSnapshot | null
    project: CardProject
    /** The published revision: channels, routes, card templates, release types and calendars. */
    config: ProjectConfig
    /** The revision the run was admitted on: its environment, action and result texts. */
    admitted: ProjectConfig
    /** The release's runs that count (`listDeploymentRuns`). */
    deploymentRuns: readonly DeploymentRun[]
    /** GRANT_BASE_URL. */
    baseUrl: string
    /** The organization of the project. */
    orgId: string
    now: Date
    /** What a deploy result of the older release route said of this end of the run (.plan/15 PV-25). */
    reported?: ReportedWords
    /** Why the run expired, as its status change records it. */
    expiredBy?: string
}

/** A person as a card names them: by name, or by a verified address where there is none. */
export const cardName = (person: CardPerson | null | undefined) =>
    person?.name?.trim() || person?.email || null

/** A person in `run.requestedBy`, `run.approvedBy` and `actor` (07 §4.7): a map, whatever is not known. */
const identity = (person: CardPerson | null) => ({ name: cardName(person), email: person?.email ?? null })

/** The same as a card shows it: a display name is text like any other that was sent. */
const carded = (person: CardPerson | null) => {
    const { name, email } = identity(person)

    return { name: name === null ? null : cardText(name), email }
}

/**
 * Each person's approval once, by id where there is one. Of a run that has not had enough, only those that
 * still count; afterwards all it was given, whatever became of its approvers.
 */
export function cardApprovals({ people, run }: Pick<RunCardFacts, 'people' | 'run'>) {
    const seen = new Set<string>()

    return people.decisions.filter((decision) => {
        if (decision.decision !== 'approved' || !(run.queued || decision.counts)) return false
        if (decision.id === null) return true
        if (seen.has(decision.id)) return false
        seen.add(decision.id)
        return true
    })
}

export const runReleasePage = (facts: RunCardFacts) =>
    grantPage(facts, `/projects/${encodeURIComponent(facts.project.slug)}/releases/${facts.release.id}`)

export const runPage = (facts: RunCardFacts) =>
    grantPage(facts, `/projects/${encodeURIComponent(facts.project.slug)}/runs/${facts.run.number}`)

/** How many changes the release that the run had lists, those a card does not name included. */
export const changesCountOf = ({ release, run, snapshot }: RunCardFacts) =>
    release.revision === run.releaseRevision ? release.changesCount : (snapshot?.changesCount ?? 0)

/**
 * The release as the run had it. After a later build, what the row holds of that build is left out, and a card
 * takes it from what the run kept, where it kept it. A route that reads it does not match (`routeRunEvent`).
 * The tag stays, so its version does.
 */
function releaseOf(
    { release, config, admitted, run, snapshot, deploymentRuns }: RunCardFacts,
    announced: boolean
) {
    const namespaceOf = announced ? releaseNamespace : cardReleaseNamespace
    if (release.revision === run.releaseRevision) return namespaceOf(release, config, deploymentRuns)

    const scheme = admitted.releaseTypes.find((type) => type.id === release.releaseTypeId)?.version
    const version = (scheme && parseVersion(release.tag, scheme)) ?? {
        scheme: 'none' as const,
        raw: release.tag,
        prerelease: [],
        build: []
    }
    const tagOnly = {
        ...release,
        version,
        commitSha: null,
        ref: null,
        url: null,
        buildUrl: null,
        fields: {},
        authors: [],
        changes: [],
        changesCount: 0
    }
    // What the run kept is what a card may show, not what was announced: routes are not judged by it.
    const kept = announced ? null : snapshot
    const asRun = kept
        ? {
              ...tagOnly,
              commitSha: kept.commitSha,
              ref: kept.ref,
              url: kept.url,
              buildUrl: kept.buildUrl ?? null,
              fields: kept.fields,
              authors: kept.authors ?? [],
              // What a run keeps of a change is what a card shows of one.
              changes: (kept.changes ?? []).map((change) => ({
                  ...change,
                  authorLogin: null,
                  prUrl: null,
                  committedAt: null
              })),
              changesCount: kept.changesCount ?? 0
          }
        : tagOnly

    return {
        // Where an earlier build had reached is not told from what is read now.
        ...namespaceOf(asRun, config, []),
        revision: run.releaseRevision,
        status: null,
        source: null
    }
}

/**
 * The environment the run was admitted for, with the calendar dispatch judges: the published one, or the
 * admitted one when the environment is gone.
 */
function environmentOf({ run, config, admitted, now }: RunCardFacts) {
    const inRevision = (revision: ProjectConfig) => {
        const index = revision.environments.findIndex(({ id }) => id === run.environmentId)
        const environment = revision.environments[index]

        return environment && { environment, index, timezone: revision.project.timezone }
    }
    const asAdmitted = inRevision(admitted)
    const asPublished = inRevision(config)
    const own = asAdmitted ?? asPublished
    const timed = asPublished ?? asAdmitted

    if (!own || !timed) return null

    return environmentNamespace(own.environment, own.index, timed, now)
}

type Environment = ProjectConfig['environments'][number]

/**
 * What an event holds of an environment (07 §4.3): as `timed` has its calendar at `now`, in the project's time
 * zone.
 */
export function environmentNamespace(
    environment: Environment,
    index: number,
    timed: { environment: Environment; timezone: string | undefined },
    now: Date
) {
    const judged = calendarAt(timed.environment, now, timed.timezone)
    const state = judged.kind === 'known' ? judged.state : null

    return {
        id: environment.id,
        name: environment.name,
        order: BigInt(environment.order ?? index),
        protected: environment.protected,
        frozen: state?.frozen ?? null,
        freezeReason: state?.freezeReason ?? null,
        locked: false,
        lockReason: null,
        // True where there are no business hours (07 §4.3).
        withinBusinessHours: state ? (state.withinBusinessHours ?? true) : null
    }
}

export const actionIn = (config: ProjectConfig, id: string) =>
    config.actions.find((action) => action.id === id)

/** The channels an action's `notify` adds for an event (03 D-03.6). */
export const notifiedBy = (action: ProjectConfig['actions'][number] | undefined, event: CardEvent) =>
    (action?.notify ?? []).flatMap((entry) =>
        (entry.events as readonly CardEvent[]).includes(event) ? entry.channels : []
    )

function actionOf({ run, config, admitted }: RunCardFacts) {
    const action = actionIn(admitted, run.actionId) ?? actionIn(config, run.actionId)

    return {
        id: run.actionId,
        label: action?.label ?? run.actionId,
        style: action?.style ?? 'default',
        executorKind: action?.executor.kind ?? null
    }
}

/**
 * The namespaces a run's event has (07 §4.3–§4.8). An approval card stays as the approval left it, so what
 * happens to the run afterwards does not change it. `announced` keeps what was sent as it came, for routes to
 * be judged by; else credentials are hidden, for a card.
 */
export function runScope(facts: RunCardFacts, announced = false) {
    const { run, placement, people } = facts
    const onRelease = placement.card === 'release'
    const startedAt = onRelease ? run.startedAt : null
    const finishedAt = onRelease && placement.event === 'run.finished' ? run.finishedAt : null
    const { durationSeconds } = finishedRunCardTiming({ startedAt, finishedAt }, 'en').run
    const person = announced ? identity : carded
    const requestedBy = person(people.requester)

    return {
        release: releaseOf(facts, announced),
        environment: environmentOf(facts),
        action: actionOf(facts),
        run: {
            id: run.id,
            number: BigInt(run.number),
            url: runPage(facts),
            status: placement.status,
            attempt: null,
            reason: run.reason === null || announced ? run.reason : cardText(run.reason),
            requestedBy,
            approvedBy: cardApprovals(facts)
                .map(person)
                .filter(({ name }) => name !== null),
            startedAt,
            finishedAt,
            durationSeconds,
            externalUrl: !onRelease ? null : announced ? run.externalUrl : cardLink(run.externalUrl)
        },
        // Who asked, on every card of the run (08 §6.1). Who ended it is said with the status.
        actor: {
            id: people.requester?.id ?? null,
            ...requestedBy,
            orgRole: null,
            roles: [],
            groups: [],
            source: run.source
        }
    }
}

/** What a run's event may hold null under `run` and `environment`, save what `unknownNames` passes over. */
export const RUN_EVENT_NULLS = {
    run: {
        attempt: 'always',
        reason: 'sometimes',
        startedAt: 'sometimes',
        finishedAt: 'sometimes',
        durationSeconds: 'sometimes',
        externalUrl: 'sometimes'
    },
    environment: { freezeReason: 'sometimes', lockReason: 'always' }
} as const

/** The `event` namespace of a run event, which routes and card templates read (07 §4.8). */
export function runEventNamespace(facts: RunCardFacts, announced = false) {
    const scope = runScope(facts, announced)

    return {
        type: facts.placement.event,
        status: facts.placement.status,
        release: inEvent(scope.release),
        environment: scope.environment,
        action: scope.action,
        run: scope.run,
        actor: scope.actor
    }
}

/** The parts of `release` that belong to one build of it, and change with the next. */
export const OF_ONE_BUILD = [
    'status',
    'source',
    'url',
    'buildUrl',
    'commit',
    'fields',
    'changes',
    'changesTruncated',
    'authors',
    'deployments',
    'succeededEnvironments'
]

/** Of them, what an event holds the same whatever the build, as it carries no change list (07 §4.8). */
const UNCARRIED = ['changes', 'changesTruncated']

/** Of the actor of a run's event, what is never put there: it is empty whatever the person holds. */
export const NOT_HELD = ['orgRole', 'roles', 'groups']

/** Of the environment, what its calendar says. */
export const OF_CALENDAR = ['frozen', 'freezeReason', 'withinBusinessHours']

/**
 * The names of a run's event that Grant cannot answer for: what a later build has replaced, a name, an address
 * or an id it does not have of someone, the actor's roles and groups, and what a calendar it cannot read
 * would say. A list of approvers lacks a name or an address when any of them does, those too that cannot be
 * named and so are not listed: a condition does not say which of them it means. A map has in it whatever
 * stands under it, so the event taken whole has all of these.
 */
function unknownNames(facts: RunCardFacts): UnknownNames {
    const rebuilt = facts.release.revision !== facts.run.releaseRevision
    const requestedBy = identity(facts.people.requester)
    const actor = { id: facts.people.requester?.id ?? null, ...requestedBy }
    const lacks = (person: object, key?: string | number) =>
        key === undefined
            ? Object.values(person).includes(null)
            : (person as Record<string, unknown>)[key] === null
    const approvers = cardApprovals(facts).some((decision) => lacks(identity(decision)))
    // It is null only when the calendar could not be read.
    const uncalendared = environmentOf(facts)?.frozen === null

    return ([namespace, part, key, field]) => {
        if (namespace !== 'event') return false
        // The actor's roles are in it.
        if (part === undefined) return true
        if (part === 'release') {
            const replaced = OF_ONE_BUILD.includes(`${key}`) && !UNCARRIED.includes(`${key}`)

            return rebuilt && (key === undefined || replaced)
        }
        if (part === 'actor') return key === undefined || NOT_HELD.includes(`${key}`) || lacks(actor, key)
        if (part === 'environment') {
            return uncalendared && (key === undefined || OF_CALENDAR.includes(`${key}`))
        }
        if (part !== 'run') return false
        if (key === undefined) return approvers || lacks(requestedBy)

        return key === 'requestedBy' ? lacks(requestedBy, field) : key === 'approvedBy' && approvers
    }
}

/**
 * The channels a run's event goes to: those the project's routes give, and those its action's `notify` adds
 * for the event (03 D-03.6). The action is read as published now, or as admitted when it is gone.
 *
 * A route whose answer may depend on what is not known of the run does not match: anything of a build that a
 * later one has replaced, or a name, address or id Grant lacks. It is not a failure, so the run's news still
 * reaches the other routes' channels or the default one.
 */
export function routeRunEvent(facts: RunCardFacts, work?: WorkBudget): RoutedChannels {
    const { config, admitted, run, placement, project, now } = facts
    const event = runEventNamespace(facts, true)
    const routed = routeEvent(
        config,
        { event, project: projectNamespace(project, config), now },
        unknownNames(facts),
        work
    )
    const action = actionIn(config, run.actionId) ?? actionIn(admitted, run.actionId)
    const ids = new Set(routed.channels.map((channel) => channel.id))

    for (const id of notifiedBy(action, placement.event)) ids.add(id)

    return {
        channels: [...ids].flatMap((id) => config.channels.filter((channel) => channel.id === id)),
        failed: routed.failed
    }
}
