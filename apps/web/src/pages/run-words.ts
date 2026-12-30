// SPDX-License-Identifier: Apache-2.0
// What one event of a run says. The writers are core's dispatch, reconcile and local-run, the stores'
// decision, work, expiry and callback writes, and the server's dispatch refusal: a payload is worded as they
// write it, and a code this page does not know gets a sentence that is true of any.

import { RUN_STATUSES } from '@grantgate/config-model'
import type { ReactNode } from 'react'
import type { RunDetail, RunEvent } from '../api.ts'
import { i18n } from '../i18n.ts'
import { inLine, kept } from '../said.tsx'
import { runStatusWord } from '../status.tsx'
import { providerOf } from './run-story.ts'
import { nameOf, tailOf } from './run-who.tsx'

export type Words = [what: string, more?: ReactNode]

/** A report from the run itself: by its token, or by the older release route. */
const isReport = ({ actor }: RunEvent) => actor === 'run_token' || actor === 'system:legacy_shim'

const OUTCOMES = {
    running: 'record.outcomeStarted',
    succeeded: 'record.outcomeSucceeded',
    failed: 'record.outcomeFailed',
    cancelled: 'record.outcomeCancelled'
} as const

const EXPIRED = {
    config_changed: 'record.expiredConfig',
    release_changed: 'record.expiredReleaseChanged',
    release_failed: 'record.expiredReleaseFailed'
} as const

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
    const t = i18n.getFixedT(null, 'operate')
    const { type, payload, toStatus, fromStatus, by } = event
    const tail = tailOf(actorOf(event))
    const who = tail ? `${nameOf(actorOf(event))} ·${tail}` : nameOf(actorOf(event))
    const provider = providerOf(run.executor)
    const Provider = provider === 'GitHub' ? provider : t('runs.providerTitle')
    const byHand = run.executor === 'manual.checklist'
    const note = text(payload.note)
    const error = (payload.error ?? {}) as {
        code?: unknown
        message?: unknown
        words?: unknown
        providerStatus?: unknown
    }
    // What the server wrote of a failure, in the page's language where it has it.
    const why = (of: { words?: unknown }, field: 'message' | 'hint', english: unknown) => {
        const written = text(english)

        return written === undefined ? undefined : kept(of.words, field, written)
    }
    // How the run got under way, as far as what was read says.
    const got = lost === null ? t('record.startedAt') : lost ? t('record.foundAt') : t('record.sentTo')
    const decided = run.approval?.decisions.find(
        (each) =>
            by &&
            each.by.id === by.id &&
            each.decision === (toStatus === 'rejected' ? 'rejected' : 'approved')
    )
    const quoted = (comment: unknown) => (text(comment) ? `“${String(comment)}”` : undefined)
    const vote: Words = [
        t('record.approvedCount', {
            who,
            count: String(payload.approvals),
            required: String(payload.required)
        }),
        quoted(decided?.comment)
    ]

    if (isVote(event)) return vote
    if (type === 'dispatch_attempt')
        return [
            Number(payload.attempt) > 1
                ? t('record.sendingAgain', { attempt: String(payload.attempt) })
                : t('record.sendingNow')
        ]
    if (type === 'dispatch_result') {
        if (payload.uncertain) {
            if (payload.reason === 'accepted')
                return [t('record.providerAccepted', { provider: Provider }), t('record.lookingStarted')]

            return [payload.reason === 'timeout' ? t('record.noAnswer') : t('record.cannotTell')]
        }
        if (payload.stopped) return [t('record.notSentStopping'), t('record.toBeSentAgain')]
        if (payload.retry) return [t('record.notSentRetry')]
        // A connector with no id of the provider's own keeps the run's, which names nothing there.
        const ref = payload.externalRef === run.id ? undefined : text(payload.externalRef)

        return [ref ? t('record.runAtProvider', { ref, provider }) : t('record.answerRecorded')]
    }
    if (type === 'provider_update')
        return [
            t('record.providerSaidStatus', { provider: Provider, status: String(payload.providerStatus) }),
            note
        ]
    if (type === 'callback_event') {
        const outcome = OUTCOMES[String(payload.status) as keyof typeof OUTCOMES]

        return [
            outcome ? t('record.reportFromRunOutcome', { outcome: t(outcome) }) : t('record.reportFromRun'),
            note
        ]
    }
    if (type === 'late_update') {
        const outcome = OUTCOMES[String(payload.status ?? toStatus) as keyof typeof OUTCOMES]

        return [
            outcome ? t('record.reportAfterwards', { outcome: t(outcome) }) : t('record.lateReport'),
            note
        ]
    }
    if (type === 'checklist_item') {
        const item = run.checklist?.items.find((each) => each.id === payload.itemId)?.text

        if (!item) {
            return [t(payload.checked ? 'record.tickedStep' : 'record.untickedStep', { who })]
        }

        return [t(payload.checked ? 'record.tickedItem' : 'record.untickedItem', { who, item })]
    }
    if (type === 'error') {
        const message = text(payload.message)
        if (payload.during === 'dispatch') {
            const status = payload.providerStatus
            // Said where the message does not have it already.
            const answered =
                status !== undefined && !message?.split(/\W+/).includes(String(status))
                    ? t('record.providerAnswered', {
                          provider: Provider,
                          status: String(status)
                      })
                    : undefined
            const more = inLine(
                why(payload, 'message', message),
                answered,
                why(payload, 'hint', payload.hint)
            )

            // Written of a time-out as of an answer: it claims neither.
            return [t('record.cannotTell'), more]
        }
        if (payload.during === 'callback') {
            const said = OUTCOMES[String(payload.reported) as keyof typeof OUTCOMES]
            const had = OUTCOMES[String(payload.provider) as keyof typeof OUTCOMES]

            // Written whichever of the two came first: the provider's word is the one that counts.
            return [
                t('record.runProviderDisagree', { provider }),
                t('record.disagreeDetail', {
                    said: said ? t(said) : t('record.somethingElse'),
                    provider,
                    had: had ? t(had) : t('record.somethingElse')
                })
            ]
        }
        const said = why(payload, 'message', message)
        if (payload.during === 'correlation') return [t('record.couldNotLook'), said]
        if (payload.during === 'status') return [t('record.couldNotAsk', { provider }), said]

        return [t('record.wentWrong'), said]
    }
    if (type === 'note') return [t('record.noteAdded'), note]
    if (type === 'link') return [t('record.linkAdded')]
    if (type === 'card_updated') return [t('record.cardUpdated')]
    if (type !== 'status_changed') return [t('record.cannotDescribe')]

    if (fromStatus === null) return [t('record.askedToRun', { who, action: run.action.label })]
    if (isReport(event)) {
        const outcome = OUTCOMES[String(toStatus) as keyof typeof OUTCOMES]
        if (outcome) return [t('record.reportFromRunOutcome', { outcome: t(outcome) }), note]
    }
    if (toStatus === 'rejected') return [t('record.rejectedIt', { who }), quoted(decided?.comment)]
    if (toStatus === 'expired') {
        const unapproved = payload.reason === 'approval_expired' && fromStatus === 'awaiting_approval'

        return [
            unapproved
                ? t('record.expiredBeforeApproval')
                : EXPIRED[String(payload.reason) as keyof typeof EXPIRED]
                  ? t(EXPIRED[String(payload.reason) as keyof typeof EXPIRED])
                  : t('record.expired')
        ]
    }
    if (toStatus === 'cancelled') {
        const still =
            payload.confirmedMayStillBeRunning && !ended ? t('record.mayStillAt', { provider }) : undefined
        const more = [quoted(payload.comment), still].filter(Boolean).join(' ')

        return [
            t('record.cancelledBy', {
                actor: payload.cancelReason === 'provider' ? Provider : who
            }),
            more || undefined
        ]
    }
    if (toStatus === 'running') {
        if (byHand) return [t('record.startedByHand')]

        // Where the run's settings cannot be read, nothing says that it was sent anywhere.
        return [run.executor ? `${got} ${provider}` : t('runs.startedStation')]
    }
    if (toStatus === 'dispatch_failed') {
        const code = String(error.code)
        const answered = error.providerStatus
        // Whether it may have started is the server's to say: a missing status does not mean it never left.
        // One before the send keeps its provider's status too, so the words hold for that as for a refusal.
        const what =
            code === 'correlation_timeout'
                ? t('record.gaveUpLooking')
                : run.unstarted !== 'never'
                  ? t('record.cannotTell')
                  : code.startsWith('dispatch_')
                    ? // Grant's own refusal, which can come after a try that a provider answered.
                      tried === null
                        ? t('record.didNotStartEvent')
                        : tried
                          ? t('record.gaveUpSending')
                          : byHand || !run.executor
                            ? t('record.didNotStartAction')
                            : t('record.didNotSend')
                    : answered !== undefined
                      ? t('record.answeredAndDidNotStart', {
                            provider: Provider,
                            status: String(answered)
                        })
                      : run.executor
                        ? t('record.wasNotSent')
                        : t('record.didNotStartEvent')

        return [what, why(error, 'message', error.message)]
    }
    if (toStatus === 'timed_out') return [t('record.stoppedWaitingRun'), why(error, 'message', error.message)]
    if (toStatus === 'succeeded' || toStatus === 'failed') {
        if (by)
            return [t('record.markedStatus', { who, status: runStatusWord(toStatus).toLowerCase() }), note]
        if (payload.providerStatus !== undefined)
            return [
                t('record.providerReports', {
                    provider: Provider,
                    status: runStatusWord(toStatus).toLowerCase()
                }),
                note
            ]
        if (fromStatus === 'queued' && run.executor && run.resultMode) {
            const done =
                lost === false
                    ? t('record.answeredDone')
                    : t('record.itStatus', { status: runStatusWord(toStatus).toLowerCase() })

            return [`${got} ${provider}`, run.resultMode === 'fire_and_forget' ? t('runs.notFollowed') : done]
        }
    }
    const status = known(toStatus)

    return [
        t('record.statusOfAction', {
            action: run.action.label,
            status: status ? runStatusWord(status).toLowerCase() : String(toStatus)
        }),
        note
    ]
}
