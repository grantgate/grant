// SPDX-License-Identifier: Apache-2.0
// What a run's card is rendered with for a channel (.plan/08 §6), the `result` texts of its action included
// (03 §8.8). Pure, as `run-card.ts` is.

import { type CardInput, type CardIssue, strings } from '@grantgate/card-model'
import type { Channel } from '@grantgate/config-model'
import { parseTemplate, render, stringify } from '@grantgate/expression'
import { cardText } from './card-values.ts'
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

/** 03 §8.8: a title is at most this long once rendered, a note this long. */
const MAX_TITLE = 150
const MAX_NOTE = 500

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
        // What a run was given is not shown on a card.
        inputs: {},
        actor: scope.actor,
        run: scope.run,
        now
    }
    const rebuilt = facts.release.revision !== run.releaseRevision
    const text = (source: string | null | undefined, path: string, max: number) => {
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

        // A text can put values together into a link with a user in it, which none of them was alone.
        return storedText(cardText(rendered.trim()), max)
    }
    const key = TITLE_KEYS[run.status as keyof typeof TITLE_KEYS]
    const word = strings(channel.locale).status[run.status]
    // Text from outside, so never a template. A title is one line.
    const reported = (value: string | undefined, max: number) =>
        storedText(cardText(value?.trim() ?? ''), max)
    const title = facts.reported?.title?.replace(/\s+/g, ' ')

    return {
        status: run.status,
        title:
            reported(title, MAX_TITLE) ||
            text(key && result?.titles[key], `result.titles.${key}`, MAX_TITLE) ||
            // 03 §8.8's default, in the channel's language: "Deploy succeeded".
            `${scope.action.label} ${word.toLocaleLowerCase(channel.locale)}`,
        note: reported(facts.reported?.note, MAX_NOTE) || text(result?.note, 'result.note', MAX_NOTE) || null,
        duration: finishedRunCardTiming(scope.run, channel.locale).result.duration
    }
}

/** Says which link was left off the card, and not its address. */
const withheld = (name: string, path: string): CardIssue => ({
    code: 'CARD-208',
    message: `The ${name} link was left out: it carries a user name, a password or a credential, or is no address. Send a plain link`,
    path
})

/** What a run's card is rendered with for a channel (08 §6). */
export function runCardInput(
    facts: RunCardFacts & {
        channel: Channel
        /** The published revision's number, carried in buttons to tell old cards (08 §2). */
        revision: number
        /** The release's buttons; none unless given. No run has buttons of its own yet. */
        buttons?: CardInput['buttons']
    }
): { input: CardInput; warnings: CardIssue[] } {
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
            result: placement.event === 'run.finished' ? resultOf(facts, scope, channel, warnings) : null,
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
            openInGrant: runReleasePage(facts),
            ...(scope.release.url && { releaseNotes: scope.release.url }),
            ...(scope.release.buildUrl && { buildLog: scope.release.buildUrl }),
            ...(scope.run.externalUrl && { runLog: scope.run.externalUrl })
        }
    }

    return { input, warnings }
}
