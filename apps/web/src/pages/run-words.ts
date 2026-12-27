// SPDX-License-Identifier: Apache-2.0
// What one event of a run says. The writers are core's dispatch, reconcile and local-run, the stores'
// decision, work, expiry and callback writes, and the server's dispatch refusal: a payload is worded as they
// write it, and a code this page does not know gets a sentence that is true of any.

import { RUN_STATUSES } from '@grantgate/config-model'
import { runStatusWord } from '@grantgate/ui'
import type { RunDetail, RunEvent } from '../api.ts'
import { providerOf } from './run-story.ts'
import { nameOf, tailOf } from './run-who.tsx'

export type Words = [what: string, more?: string]

/** A report from the run itself: by its token, or by the older release route. */
const isReport = ({ actor }: RunEvent) => actor === 'run_token' || actor === 'system:legacy_shim'

const OUTCOMES: Record<string, string> = {
    running: 'it had started',
    succeeded: 'it succeeded',
    failed: 'it failed',
    cancelled: 'it was cancelled'
}

const EXPIRED: Record<string, string> = {
    config_changed: 'It expired: the project’s configuration changed',
    release_changed: 'It expired: the release was built again',
    release_failed: 'It expired: the build of the release failed'
}

/** A status as the server writes it: one this page has not heard of has no stamp. */
export const known = (status: unknown) => RUN_STATUSES.find((each) => each === status)

const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined)

export const isVote = ({ type, toStatus, payload }: RunEvent) =>
    type === 'approval' || (toStatus === 'queued' && payload.approvals !== undefined)

/** Who did it; a person's id is bare, as `by` has it. */
export const actorOf = ({ actor, by }: RunEvent) => by ?? { id: actor.replace(/^user:/, ''), name: null }

/** What the record around an event says of it; null where what was read does not say. */
export interface Seen {
    /** A send before it ended without a run to show for it. */
    lost?: boolean | null
    /** A send was claimed before it. */
    tried?: boolean | null
    /** The run has since said how it ended there. */
    ended?: boolean
}

export function eventText(
    event: RunEvent,
    run: RunDetail,
    { lost = false, tried = false, ended = false }: Seen = {}
): Words {
    const { type, payload, toStatus, fromStatus, by } = event
    const tail = tailOf(actorOf(event))
    const who = tail ? `${nameOf(actorOf(event))} ·${tail}` : nameOf(actorOf(event))
    const provider = providerOf(run.executor)
    const Provider = provider === 'GitHub' ? provider : 'The provider'
    const byHand = run.executor === 'manual.checklist'
    const note = text(payload.note)
    const error = (payload.error ?? {}) as { code?: unknown; message?: unknown; providerStatus?: unknown }
    // How the run got under way, as far as what was read says.
    const got = lost === null ? 'Started at' : lost ? 'Grant found it at' : 'Sent to'
    const decided = run.approval?.decisions.find(
        (each) =>
            by &&
            each.by.id === by.id &&
            each.decision === (toStatus === 'rejected' ? 'rejected' : 'approved')
    )
    const quoted = (comment: unknown) => (text(comment) ? `“${String(comment)}”` : undefined)
    const vote: Words = [
        `${who} approved, ${String(payload.approvals)} of ${String(payload.required)}`,
        quoted(decided?.comment)
    ]

    if (isVote(event)) return vote
    if (type === 'dispatch_attempt')
        return [Number(payload.attempt) > 1 ? `Sending again, attempt ${String(payload.attempt)}` : 'Sending']
    if (type === 'dispatch_result') {
        if (payload.uncertain) {
            if (payload.reason === 'accepted')
                return [`${Provider} accepted it`, 'Grant is looking for the run it started']

            return [
                payload.reason === 'timeout' ? 'No answer came back' : 'Grant cannot tell whether it started'
            ]
        }
        if (payload.stopped) return ['Not sent: Grant was stopping', 'It is to be sent again']
        if (payload.retry) return ['Not sent, to be tried again']
        // A connector with no id of the provider's own keeps the run's, which names nothing there.
        const ref = payload.externalRef === run.id ? undefined : text(payload.externalRef)

        return [ref ? `It is run ${ref} at ${provider}` : 'Grant recorded the answer to the send']
    }
    if (type === 'provider_update') return [`${Provider} said ${String(payload.providerStatus)}`, note]
    if (type === 'callback_event') {
        const outcome = OUTCOMES[String(payload.status)]

        return [outcome ? `The run reported that ${outcome}` : 'A report from the run', note]
    }
    if (type === 'late_update') {
        const outcome = OUTCOMES[String(payload.status ?? toStatus)]

        return [outcome ? `The run reported afterwards that ${outcome}` : 'A late report from the run', note]
    }
    if (type === 'checklist_item') {
        const item = run.checklist?.items.find((each) => each.id === payload.itemId)?.text

        return [`${who} ${payload.checked ? 'ticked' : 'unticked'} ${item ? `“${item}”` : 'a step'}`]
    }
    if (type === 'error') {
        const message = text(payload.message)
        if (payload.during === 'dispatch') {
            const status = payload.providerStatus
            // Said where the message does not have it already.
            const answered =
                status !== undefined && !message?.split(/\W+/).includes(String(status))
                    ? `${Provider} answered ${String(status)}.`
                    : undefined
            const more = [message, answered, text(payload.hint)].filter(Boolean).join(' ')

            // Written of a time-out as of an answer: it claims neither.
            return ['Grant cannot tell whether it started', more || undefined]
        }
        if (payload.during === 'callback') {
            const said = OUTCOMES[String(payload.reported)] ?? 'something else'
            const had = OUTCOMES[String(payload.provider)] ?? 'something else'

            // Written whichever of the two came first: the provider's word is the one that counts.
            return [
                `The run and ${provider} disagree`,
                `The run reported that ${said}; ${provider} says that ${had}, which stands`
            ]
        }
        if (payload.during === 'correlation') return ['Grant could not look for the run', message]
        if (payload.during === 'status') return [`Grant could not ask ${provider} how it goes`, message]

        return ['Something went wrong', message]
    }
    if (type === 'note') return ['A note was added', note]
    if (type === 'link') return ['A link was added']
    if (type === 'card_updated') return ['A chat card was updated']
    if (type !== 'status_changed') return ['Grant recorded something this page cannot describe']

    if (fromStatus === null) return [`${who} asked to run ${run.action.label}`]
    if (isReport(event)) {
        const outcome = OUTCOMES[String(toStatus)]
        if (outcome) return [`The run reported that ${outcome}`, note]
    }
    if (toStatus === 'rejected') return [`${who} rejected it`, quoted(decided?.comment)]
    if (toStatus === 'expired') {
        const unapproved = payload.reason === 'approval_expired' && fromStatus === 'awaiting_approval'

        return [
            unapproved
                ? 'It expired before it was approved'
                : (EXPIRED[String(payload.reason)] ?? 'It expired')
        ]
    }
    if (toStatus === 'cancelled') {
        const still =
            payload.confirmedMayStillBeRunning && !ended
                ? `It may still be running at ${provider}.`
                : undefined
        const more = [quoted(payload.comment), still].filter(Boolean).join(' ')

        return [`${payload.cancelReason === 'provider' ? Provider : who} cancelled it`, more || undefined]
    }
    if (toStatus === 'running') {
        if (byHand) return ['Started, to be done by hand']

        // Where the run's settings cannot be read, nothing says that it was sent anywhere.
        return [run.executor ? `${got} ${provider}` : 'Started']
    }
    if (toStatus === 'dispatch_failed') {
        const code = String(error.code)
        const answered = error.providerStatus
        // Whether it may have started is the server's to say: a missing status does not mean it never left.
        // One before the send keeps its provider's status too, so the words hold for that as for a refusal.
        const what =
            code === 'correlation_timeout'
                ? 'Grant gave up looking for it'
                : run.unstarted !== 'never'
                  ? 'Grant cannot tell whether it started'
                  : code.startsWith('dispatch_')
                    ? // Grant's own refusal, which can come after a try that a provider answered.
                      tried === null
                        ? 'It did not start'
                        : tried
                          ? 'Grant gave up sending it'
                          : `Grant did not ${byHand || !run.executor ? 'start' : 'send'} it`
                    : answered !== undefined
                      ? `${Provider} answered ${String(answered)}, and it did not start`
                      : run.executor
                        ? 'It was not sent'
                        : 'It did not start'

        return [what, text(error.message)]
    }
    if (toStatus === 'timed_out') return ['Grant stopped waiting', text(error.message)]
    if (toStatus === 'succeeded' || toStatus === 'failed') {
        if (by) return [`${who} marked it ${toStatus}`, note]
        if (payload.providerStatus !== undefined) return [`${Provider} reports that it ${toStatus}`, note]
        if (fromStatus === 'queued' && run.executor && run.resultMode) {
            const done = lost === false ? 'It answered that it was done' : `It ${toStatus}`

            return [
                `${got} ${provider}`,
                run.resultMode === 'fire_and_forget' ? 'Grant does not follow it' : done
            ]
        }
    }
    const status = known(toStatus)

    return [`${run.action.label}: ${status ? runStatusWord(status).toLowerCase() : String(toStatus)}`, note]
}
