// SPDX-License-Identifier: Apache-2.0
// A run on chat cards (.plan/08 §6–§7): which cards show it as it stands, which channels its event goes to
// (03 D-03.6) and what a card is rendered with. Pure: the job that posts it reads and writes through ports.
//
// A run that waits for approval has a card of its own, so that another run's news does not replace the one
// card someone has to act on. What became of a run that was or may have been sent is on its release's card.
// One that never was changes only its approval card: the release can still be deployed.

import { type CardInput, type CardIssue, strings } from '@grantgate/card-model'
import type { CardEvent, Channel, Environment, ProjectConfig, RunStatus } from '@grantgate/config-model'
import { render, stringify } from '@grantgate/expression'
import { calendarAt } from './calendar.ts'
import type { ReleaseRecord, RunResult } from './ports.ts'
import { redactSecrets, storedText } from './redact.ts'
import {
    type CardProject,
    projectNamespace,
    type RoutedChannels,
    releaseCardKey,
    releaseNamespace,
    routeEvent
} from './release-card.ts'
import { CANCELLED_UNCONFIRMED } from './run-callback.ts'
import { finishedRunCardTiming } from './run-card-timing.ts'

/** The card of a run that asked for approval. */
export const runCardKey = (runId: string) => `run:${runId}`

export interface CardPerson {
    /** Grant's user id; null when Grant no longer has the person. */
    id: string | null
    name: string | null
    /** An address the person has proved is theirs, and no other. */
    email: string | null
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
    decisions: Array<CardPerson & { decision: 'approved' | 'rejected'; at: Date }>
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
    const approval = (status: RunStatus, posts = false): RunCardPlacement[] =>
        run.approvalsRequired > 0 ? [{ card: 'approval', event: 'run.awaiting_approval', status, posts }] : []
    const release = (event: 'run.started' | 'run.finished'): RunCardPlacement => ({
        card: 'release',
        event,
        status: run.status,
        posts: true
    })

    switch (run.status) {
        case 'awaiting_approval':
            return approval(run.status, true)
        case 'queued':
            return approval('queued')
        case 'running':
            return [...approval('queued'), release('run.started')]
        case 'succeeded':
        case 'failed':
        case 'timed_out':
        case 'dispatch_failed':
            return [...approval('queued'), release('run.finished')]
        case 'cancelled':
            return run.sent ? [...approval('queued'), release('run.finished')] : approval(run.status)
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
    project: CardProject
    /** The published revision: channels, routes, card templates and release types. */
    config: ProjectConfig
    /** The revision the run was admitted on: its environment, action and result texts. */
    admitted: ProjectConfig
    /** GRANT_BASE_URL. */
    baseUrl: string
    now: Date
}

/** A person as a card names them: by name, or by a verified address where there is none. */
const named = (person: CardPerson) => ({
    name: person.name?.trim() || person.email,
    email: person.email
})

const nameOf = (person: CardPerson | null | undefined) => (person ? named(person).name : null)

/** Each person's approval once, by id where there is one. */
const approvalsOf = (people: RunCardPeople) => {
    const seen = new Set<string>()

    return people.decisions.filter((decision) => {
        if (decision.decision !== 'approved') return false
        if (decision.id === null) return true
        if (seen.has(decision.id)) return false
        seen.add(decision.id)
        return true
    })
}

/** A user name or password before the host, which ends at `/`, `?`, `#` or, to a browser, `\`. */
const USERINFO = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\\]*@/i

/** A link a card may carry: no user name or password in it, and no credential anywhere. */
const cardUrl = (url: string | null) =>
    url === null || USERINFO.test(url) || redactSecrets(url) !== url ? null : url

const releasePage = ({ baseUrl, project, release }: RunCardFacts) =>
    `${baseUrl.replace(/\/+$/, '')}/projects/${encodeURIComponent(project.slug)}/releases/${release.id}`

/** The release as the run had it: what a later build changed is left out, not shown as the run's. */
function releaseOf({ release, config, run }: RunCardFacts) {
    const value = releaseNamespace(release, config)

    return release.revision === run.releaseRevision
        ? value
        : {
              ...value,
              revision: run.releaseRevision,
              commit: { sha: null, shortSha: null, message: null, branch: null },
              fields: {}
          }
}

function environmentOf({ run, config, admitted, now }: RunCardFacts) {
    if (run.environmentId === null) return null
    const found = (list: Environment[]) => list.find((each) => each.id === run.environmentId)
    const environment = found(admitted.environments) ?? found(config.environments)

    if (!environment) return null

    const calendar = calendarAt(environment, now, config.project.timezone)
    const state = calendar.kind === 'known' ? calendar.state : null

    return {
        id: environment.id,
        name: environment.name,
        order: BigInt(environment.order ?? admitted.environments.indexOf(environment)),
        protected: environment.protected,
        frozen: state?.frozen ?? null,
        freezeReason: state?.freezeReason ?? null,
        locked: false,
        lockReason: null,
        // True where there are no business hours (07 §4.3).
        withinBusinessHours: state ? (state.withinBusinessHours ?? true) : null
    }
}

const actionIn = (config: ProjectConfig, id: string) => config.actions.find((action) => action.id === id)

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
 * happens to the run afterwards does not change it.
 */
function scopeOf(facts: RunCardFacts) {
    const { run, placement, people } = facts
    const onRelease = placement.card === 'release'
    const startedAt = onRelease ? run.startedAt : null
    const finishedAt = onRelease && placement.event === 'run.finished' ? run.finishedAt : null
    const { durationSeconds } = finishedRunCardTiming({ startedAt, finishedAt }, 'en').run
    const actor = (placement.event === 'run.finished' && people.endedBy) || people.requester

    return {
        release: releaseOf(facts),
        environment: environmentOf(facts),
        action: actionOf(facts),
        run: {
            id: run.id,
            number: BigInt(run.number),
            // There is no page for a run yet.
            url: releasePage(facts),
            status: placement.status,
            attempt: null,
            reason: run.reason === null ? null : redactSecrets(run.reason),
            requestedBy: people.requester && named(people.requester),
            approvedBy: approvalsOf(people)
                .map(named)
                .filter((person) => person.name !== null),
            startedAt,
            finishedAt,
            durationSeconds,
            externalUrl: onRelease ? cardUrl(run.externalUrl) : null
        },
        actor: actor && {
            id: actor.id,
            ...named(actor),
            orgRole: null,
            roles: [],
            groups: [],
            source: run.source
        }
    }
}

/** The `event` namespace of a run event, which routes and card templates read (07 §4.8). */
export function runEventNamespace(facts: RunCardFacts) {
    const scope = scopeOf(facts)

    return {
        type: facts.placement.event,
        status: facts.placement.status,
        release: scope.release,
        environment: scope.environment,
        action: scope.action,
        run: scope.run,
        actor: scope.actor
    }
}

/**
 * The channels a run's event goes to: those the project's routes give, and those its action's `notify` adds
 * for the event (03 D-03.6). The action is read as published now, or as admitted when it is gone.
 */
export function routeRunEvent(facts: RunCardFacts): RoutedChannels {
    const { config, admitted, run, placement, project, now } = facts
    const routed = routeEvent(config, {
        event: runEventNamespace(facts),
        project: projectNamespace(project, config),
        now
    })
    const action = actionIn(config, run.actionId) ?? actionIn(admitted, run.actionId)
    const ids = new Set(routed.channels.map((channel) => channel.id))

    for (const entry of action?.notify ?? []) {
        if (entry.events.includes(placement.event)) {
            for (const id of entry.channels) ids.add(id)
        }
    }

    return {
        channels: [...ids].flatMap((id) => config.channels.filter((channel) => channel.id === id)),
        failed: routed.failed
    }
}

const TITLE_KEYS = {
    succeeded: 'succeeded',
    failed: 'failed',
    dispatch_failed: 'failed',
    cancelled: 'cancelled',
    timed_out: 'timedOut'
} as const

/** 03 §8.8: a title is at most this long once rendered, a note this long. */
const MAX_TITLE = 150
const MAX_NOTE = 500

/** The `result` namespace (08 §6.2), from the action's own texts (03 §8.8). */
function resultOf(
    facts: RunCardFacts,
    scope: ReturnType<typeof scopeOf>,
    channel: Channel,
    warnings: CardIssue[]
) {
    const { run, admitted, config, project, now } = facts
    const result = actionIn(admitted, run.actionId)?.result
    const timezone = channel.timezone ?? config.project.timezone
    const activation = {
        release: scope.release,
        project: projectNamespace(project, config),
        environment: scope.environment,
        action: scope.action,
        // What a run was given is not shown on a card: a text that reads an input renders without it.
        inputs: {},
        actor: scope.actor,
        run: scope.run,
        now
    }
    const text = (source: string | null | undefined, path: string, max: number) => {
        if (!source) return ''

        const { value, error } = render(source, activation, {
            context: 'result',
            target: 'text',
            ...(timezone && { timezone }),
            strict: false
        })

        if (error) {
            warnings.push({
                code: 'CARD-208',
                // The code only: the engine's words may quote what it was given, and go in `detail`.
                message: `A result text of the action could not be rendered and was left out (${error.code})`,
                detail: error.message,
                path
            })
            return ''
        }

        const rendered = value === null || value === undefined ? '' : stringify(value as never)

        return storedText(rendered.trim(), max)
    }
    const key = TITLE_KEYS[run.status as keyof typeof TITLE_KEYS]
    const word = strings(channel.locale).status[run.status]

    return {
        status: run.status,
        title:
            text(key && result?.titles[key], `result.titles.${key}`, MAX_TITLE) ||
            // 03 §8.8's default, in the channel's language: "Deploy succeeded".
            `${scope.action.label} ${word.toLocaleLowerCase(channel.locale)}`,
        note: text(result?.note, 'result.note', MAX_NOTE) || null,
        duration: finishedRunCardTiming(scope.run, channel.locale).result.duration
    }
}

/** What a run's card is rendered with for a channel (08 §6). No buttons yet. */
export function runCardInput(
    facts: RunCardFacts & {
        channel: Channel
        /** The published revision's number, carried in buttons to tell old cards (08 §2). */
        revision: number
    }
): { input: CardInput; warnings: CardIssue[] } {
    const { run, placement, people, release, project, config, channel, now } = facts
    const scope = scopeOf(facts)
    const warnings: CardIssue[] = []
    const catalog = strings(channel.locale)
    const approvals = approvalsOf(people)
    const rejection = people.decisions.find((decision) => decision.decision === 'rejected')
    const timezone = channel.timezone ?? config.project.timezone
    const statusBy =
        placement.status === 'rejected'
            ? nameOf(rejection)
            : placement.status === 'cancelled'
              ? nameOf(people.endedBy)
              : null
    const type = config.releaseTypes.find((item) => item.id === release.releaseTypeId)
    // Fields of a later build are not the run's.
    const fields = release.revision === run.releaseRevision ? (type?.fields ?? []) : []
    const required = BigInt(run.approvalsRequired)
    const received = BigInt(approvals.length)

    const input: CardInput = {
        cardKey: cardKeyOf(placement, run, release.id),
        rev: facts.revision,
        locale: channel.locale,
        ...(timezone && { timezone }),
        context: {
            event: runEventNamespace(facts),
            project: projectNamespace(project, config),
            release: scope.release,
            environment: scope.environment,
            action: scope.action,
            run: scope.run,
            actor: scope.actor,
            now,
            recommendations: [],
            approval:
                run.approvalsRequired > 0
                    ? {
                          required,
                          received,
                          remaining: required > received ? required - received : 0n,
                          approvers: scope.run.approvedBy,
                          decisions: people.decisions.map((decision) => ({
                              name: named(decision).name,
                              decision: decision.decision,
                              at: decision.at
                          })),
                          // Nothing expires once it no longer waits.
                          expiresAt: placement.status === 'awaiting_approval' ? run.expiresAt : null
                      }
                    : null,
            result: placement.event === 'run.finished' ? resultOf(facts, scope, channel, warnings) : null,
            freeze: null
        },
        lists: {
            approvals: people.decisions.map((decision) => ({
                name: named(decision).name ?? '',
                decision: catalog.decisions[decision.decision],
                at: decision.at.toISOString()
            }))
        },
        releaseFields: fields
            .filter((field) => field.showOnCard && Object.hasOwn(release.fields, field.key))
            .map((field) => {
                const value = release.fields[field.key]

                return {
                    label: field.label,
                    value: typeof value === 'string' ? value : JSON.stringify(value),
                    ...((field.type === 'image_ref' || field.type === 'json') && { mono: true })
                }
            }),
        status: placement.status,
        ...(statusBy && { statusBy }),
        ...(placement.status === 'cancelled' &&
            run.result?.error?.code === CANCELLED_UNCONFIRMED && { mayStillBeRunning: true }),
        buttons: { auto: [] },
        urls: {
            openInGrant: releasePage(facts),
            ...(release.url && { releaseNotes: release.url }),
            ...(scope.run.externalUrl && { runLog: scope.run.externalUrl })
        }
    }

    return { input, warnings }
}
