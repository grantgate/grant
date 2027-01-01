// SPDX-License-Identifier: Apache-2.0
// What a run's card is rendered with for a channel (.plan/08 §6), the `result` texts of its action included
// (03 §8.8). Pure, as `run-card.ts` is.

import {
    type CardInput,
    type CardIssue,
    type Decidable,
    decisionButtons,
    defaultRunTitle,
    type Locale,
    strings
} from '@grantgate/card-model'
import { type Channel, LIMITS } from '@grantgate/config-model'
import { parseTemplate, render, stringify } from '@grantgate/expression'
import { matchesActionTarget } from './action-rules.ts'
import { cardText } from './card-values.ts'
import type { RunResult } from './ports.ts'
import { storedText } from './redact.ts'
import { listedAuthor, listedChange, projectNamespace, shownFields } from './release-card.ts'
import { CANCELLED_UNCONFIRMED } from './run-callback.ts'
import {
    actionIn,
    cardApprovals,
    cardKeyOf,
    cardName,
    changesCountOf,
    OF_ONE_BUILD,
    type RunCardFacts,
    runEventNamespace,
    runPage,
    runReleasePage,
    runScope
} from './run-card.ts'
import { finishedRunCardTiming } from './run-card-timing.ts'
import { snapshotHolds } from './run-release-snapshot.ts'

const TITLE_KEYS = {
    succeeded: 'succeeded',
    failed: 'failed',
    dispatch_failed: 'failed',
    cancelled: 'cancelled',
    timed_out: 'timedOut'
} as const

const MAX_ERROR = 1000

/**
 * A stored reason in the language of a channel: its message and its hint, each as it was stored where it cannot
 * be said in that language. `time` writes a time as the channel reads it.
 */
export type ReasonWording = (
    error: NonNullable<RunResult['error']>,
    locale: Locale,
    time: (instant: string) => string
) => { message: string; hint: string | undefined }

/** A stored reason as the card says it. */
type Reason = (error: RunResult['error']) => string | null

/** The values a template reads, each by its path. */
const reads = (source: string) =>
    (parseTemplate(source).ast?.parts ?? []).flatMap((part) =>
        part.kind === 'interpolation' ? [part.path] : []
    )

/** The `result` namespace (08 §6.2): what a deploy reported, else the action's own texts. */
function resultOf(
    facts: RunCardFacts,
    scope: ReturnType<typeof runScope>,
    channel: Channel,
    warnings: CardIssue[],
    reason: Reason
) {
    const { run, admitted, config, project, now } = facts
    const result = actionIn(admitted, run.actionId)?.result
    const timezone = channel.timezone ?? config.project.timezone
    const activation = {
        release: scope.release,
        project: projectNamespace(project, config),
        environment: scope.environment,
        action: scope.action,
        // What a run was given is not shown on a card.
        inputs: {},
        actor: scope.actor,
        run: scope.run,
        now
    }
    const rebuilt = facts.release.revision !== run.releaseRevision
    const text = (source: string | null | undefined, path: string, max: number, oneLine = false) => {
        if (!source) return ''

        // It renders without what is not shown, and a `default` filter would then state what may not be so.
        const warn = (message: string) => warnings.push({ code: 'CARD-208', message, path })
        const paths = reads(source)

        if (paths.some(([root]) => root === 'inputs'))
            warn(
                'A result text of the action reads an input, which a card does not show, so it was written as if the input were empty. Take the input out of the text'
            )
        // `release` with nothing after it is all of it, the parts that were left out included.
        const replaced = ([root, ...name]: Array<string | number>) =>
            root === 'release' &&
            (name.length === 0 ||
                (OF_ONE_BUILD.includes(`${name[0]}`) &&
                    !(facts.snapshot && snapshotHolds(facts.snapshot, name))))
        if (rebuilt && paths.some(replaced))
            warn(
                'A result text of the action reads a value of a build that the release has since replaced, so what the run did not keep of it was written as empty. Take the value out of the text, or use one that a later build keeps, such as `release.tag`'
            )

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
                message: `A result text of the action could not be rendered and was left out (${error.code}). Correct that text in the result settings of the action`,
                detail: error.message,
                path
            })
            return ''
        }

        const rendered = value === null || value === undefined ? '' : stringify(value as never)

        // A title is one line, whatever its text or a value it reads holds.
        const words = oneLine ? rendered.replace(/\s+/g, ' ') : rendered

        // A text can put values together into a link with a user in it, which none of them was alone.
        return storedText(cardText(words.trim()), max)
    }
    const key = TITLE_KEYS[run.status as keyof typeof TITLE_KEYS]
    // Text from outside, so never a template. A title is one line.
    const reported = (value: string | undefined, max: number) =>
        storedText(cardText(value?.trim() ?? ''), max)
    const title = facts.reported?.title?.replace(/\s+/g, ' ')

    return {
        status: run.status,
        title:
            reported(title, LIMITS.resultTitle) ||
            text(key && result?.titles[key], `result.titles.${key}`, LIMITS.resultTitle, true) ||
            defaultRunTitle(scope.action.label, run.status, channel.locale),
        note:
            reported(facts.reported?.note, LIMITS.resultNote) ||
            text(result?.note, 'result.note', LIMITS.resultNote) ||
            null,
        duration: finishedRunCardTiming(scope.run, channel.locale).result.duration,
        // A template that reads it on a success gets nothing, whatever an earlier attempt left behind.
        error: run.status === 'succeeded' ? null : reason(run.result?.error)
    }
}

/** A time a sentence names: in the zone given, or in UTC where that is none, and saying which it is. */
function cardTime(instant: string, timezone = 'UTC') {
    const written = (zone: string) =>
        render(
            "{{ now | date('datetime') }}",
            { now: new Date(instant) },
            { context: 'card', target: 'text', timezone: zone }
        )
    const local = written(timezone)
    const [time, zone] = local.error ? [written('UTC'), 'UTC'] : [local, timezone]

    return `${stringify(time.value as never)} ${zone}`
}

/**
 * Why a run did not succeed and what to do next. A stored error holds sentences of Grant's or of its
 * connector's (`ConnectorError.message`): they may name a repository, a branch or the HTTP status the provider
 * answered with, and do not quote a provider's own words. They are cleaned here as any text on a card is, lose
 * the code marks they have for an API, and have a time they name written for people. In a channel of another
 * language they are cleaned the same way once they are said in it.
 */
function errorText(error: RunResult['error'], timezone: string | undefined) {
    const written = [error?.message, error?.hint].filter(Boolean).join(' ')
    const timed = error?.instant
        ? written.replaceAll(error.instant, cardTime(error.instant, timezone))
        : written
    const said = timed.replaceAll('`', '').replace(/\s+/g, ' ').trim()

    return storedText(cardText(said), MAX_ERROR) || null
}

/**
 * What the approval card of a request says once it ended with nothing sent: why, where Grant knows it. Such a
 * run has no card of its end.
 */
function unsentResult({ run, placement, expiredBy }: RunCardFacts, channel: Channel, reason: Reason) {
    const reasons: Record<string, string> = strings(channel.locale).expired
    const error =
        placement.status === 'expired'
            ? expiredBy && Object.hasOwn(reasons, expiredBy)
                ? reasons[expiredBy]
                : null
            : placement.status === 'dispatch_failed'
              ? reason(run.result?.error)
              : null

    return error ? { error } : null
}

/** Says which link was left off the card, and not its address. */
const withheld = (name: string, path: string): CardIssue => ({
    code: 'CARD-208',
    message: `The ${name} link was left out: it carries a user name, a password or a credential, or is no address. Send a plain link`,
    path
})

/**
 * The votes the decision route would still take. None of a release built again since, or of an action or an
 * environment the published configuration no longer has. Where an approval would be the last one, it also
 * answers to the release as it stands (superseded, or being built again, the action mostly does not take it),
 * and only rejecting is left. An earlier approval is taken whatever the status has become.
 */
function votesLeft(facts: RunCardFacts): Decidable['votes'] {
    const { run, release, config } = facts
    const action = actionIn(config, run.actionId)
    const placed =
        run.environmentId === null || config.environments.some(({ id }) => id === run.environmentId)

    if (!action || !placed || release.revision !== run.releaseRevision) return 'none'
    if (cardApprovals(facts).length + 1 < run.approvalsRequired) return 'both'

    return matchesActionTarget(action, release.releaseTypeId, release.status, run.environmentId)
        ? 'both'
        : 'reject'
}

/**
 * The buttons of the card that asks, while pressing one could still work for someone: the run waits, and its
 * deadline has not passed by what the card can know. A vote the page would refuse has no button. An archived
 * project's card is the caller's to leave without them.
 */
export function approvalButtons(facts: RunCardFacts, channel: Channel): CardInput['buttons'] {
    const { run, placement, now } = facts

    if (placement.card !== 'approval' || placement.status !== 'awaiting_approval') return undefined
    if (run.expiresAt && run.expiresAt <= now) return undefined

    return decisionButtons({
        page: runPage(facts),
        locale: channel.locale,
        actionId: run.actionId,
        environmentId: run.environmentId,
        votes: votesLeft(facts)
    })
}

/** What a run's card is rendered with for a channel (08 §6). */
export function runCardInput(
    facts: RunCardFacts & {
        channel: Channel
        /** The published revision's number, carried in buttons to tell old cards (08 §2). */
        revision: number
        /** The release's buttons, or those that decide on the run; none unless given. */
        buttons?: CardInput['buttons']
        /** Says a stored reason in the channel's language; without it the reason is as it was stored. */
        wording?: ReasonWording
    }
): {
    input: CardInput
    warnings: CardIssue[]
    /** Where the reason was said in the channel's language: the same input with the reason as stored. */
    unworded?: CardInput
} {
    const { run, placement, people, release, project, config, channel, now } = facts
    const scope = runScope(facts)
    const warnings: CardIssue[] = []
    const catalog = strings(channel.locale)
    const timezone = channel.timezone ?? config.project.timezone
    const type = config.releaseTypes.find((item) => item.id === release.releaseTypeId)
    const required = BigInt(run.approvalsRequired)
    // Once queued it had enough, whoever of its approvers could still give theirs today.
    const received = run.queued ? required : BigInt(cardApprovals(facts).length)
    // A display name is text like any other that was sent.
    const named = (person: Parameters<typeof cardName>[0]) =>
        cardText(cardName(person) ?? catalog.unknownPerson)
    const decisions = people.decisions.map((decision) => ({
        name: named(decision),
        email: decision.email,
        decision: decision.decision,
        at: decision.at
    }))
    const rejection = decisions.find(({ decision }) => decision === 'rejected')
    const statusBy =
        placement.status === 'rejected'
            ? rejection?.name
            : ['cancelled', 'succeeded', 'failed'].includes(placement.status)
              ? people.endedBy && named(people.endedBy)
              : null
    // Of a later build, the release's link is not the run's: the run's is one it kept, or one it kept out.
    const sameBuild = release.revision === run.releaseRevision
    const lacks = (link: 'url' | 'buildUrl') =>
        sameBuild ? release[link] && !scope.release[link] : facts.snapshot?.linksWithheld?.includes(link)
    if (lacks('url')) warnings.push(withheld('release notes', 'urls.releaseNotes'))
    if (lacks('buildUrl')) warnings.push(withheld('build log', 'urls.buildLog'))
    if (placement.card === 'release' && run.externalUrl && !scope.run.externalUrl)
        warnings.push(withheld('run log', 'urls.runLog'))

    let stored: string | null | undefined
    const reason: Reason = (error) => {
        const written = errorText(error, timezone)
        if (!error || !facts.wording) return written

        const worded = facts.wording(error, channel.locale, (instant) => cardTime(instant, timezone))
        const said = errorText({ ...error, ...worded }, timezone)
        if (said !== written) stored = written

        return said
    }
    const result =
        placement.event === 'run.finished'
            ? resultOf(facts, scope, channel, warnings, reason)
            : unsentResult(facts, channel, reason)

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
                          decisions: decisions.map(({ name, decision, at }) => ({ name, decision, at })),
                          // Nothing expires once it no longer waits.
                          expiresAt: placement.status === 'awaiting_approval' ? run.expiresAt : null
                      }
                    : null,
            result,
            freeze: null
        },
        lists: {
            changes: scope.release.changes.map(listedChange),
            authors: scope.release.authors.map(listedAuthor),
            approvals: decisions.map(({ name, email, decision, at }) => ({
                name,
                ...(email && { email }),
                decision: catalog.decisions[decision],
                at: at.toISOString()
            }))
        },
        totals: { changes: changesCountOf(facts) },
        releaseFields: shownFields(type, scope.release.fields),
        status: placement.status,
        ...(statusBy && { statusBy }),
        ...(placement.status === 'cancelled' &&
            run.result?.error?.code === CANCELLED_UNCONFIRMED && { mayStillBeRunning: true }),
        buttons: facts.buttons ?? { auto: [] },
        urls: {
            // The card of a release opens the release, the run's own card the run.
            openInGrant: placement.card === 'release' ? runReleasePage(facts) : runPage(facts),
            release: runReleasePage(facts),
            ...(scope.release.url && { releaseNotes: scope.release.url }),
            ...(scope.release.buildUrl && { buildLog: scope.release.buildUrl }),
            ...(scope.run.externalUrl && { runLog: scope.run.externalUrl })
        }
    }

    return {
        input,
        warnings,
        ...(stored !== undefined && {
            unworded: { ...input, context: { ...input.context, result: { ...result, error: stored } } }
        })
    }
}
