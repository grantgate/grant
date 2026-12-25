// SPDX-License-Identifier: Apache-2.0
// How a card job sends a card (09 §7.1, D-09.34): under the card's lease it posts it, or edits the one that
// is there, writes down what it sent, and gives the card back. What a card says, and whether that is news, is
// for the job to say (release-cards.ts).
//
// A post that may have reached the platform without saying where is recorded by its event, so no retry posts
// that event twice.

import type { Channel } from '@grantgate/config-model'
import {
    ConnectorError,
    type MessageRef,
    type Notifier,
    type NotifierManifest,
    type RenderedMessage
} from '@grantgate/connector-sdk'
import type { Clock } from '@grantgate/core'
import type {
    CardMessageRow,
    CardMessageStore,
    CardRecord,
    CardUpdateMode,
    ConnectionRow,
    ConnectionStore,
    JobRow,
    RunStore
} from '@grantgate/db'
import { errorFields, logFields, withCode } from './error-text.ts'
import { PermanentJobError } from './jobs.ts'

/** How long a card job holds a card: longer than a job's time (JOB_TIMEOUT_MS), so it never lapses mid-post. */
export const CARD_LEASE_MS = 90_000
/** A card another job holds is tried again this much later, without using up an attempt. */
export const CARD_BUSY_RETRY_MS = 5000
/**
 * A card job queued longer ago than this is skipped: cards that late (jobs queued before anything posted
 * them, such as on an upgrade, or held up by a long outage) would flood a channel with old news.
 */
export const CARD_STALE_MS = 24 * 60 * 60_000
/** Recording what was posted is tried this many times: the post itself must not be repeated. */
const RECORD_ATTEMPTS = 5
/** Doubling from this: 0.2, 0.4, 0.8 and 1.6 s, long enough to outlast a database blip. */
const RECORD_RETRY_MS = 200

/** Marks what a new card's job is sending, so that no later job edits the card before it instead. */
export const NEW = 'new '

/** A wait that does not hold the process open. */
const timerWait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref())

export interface CardNotifier {
    notifier: Notifier
    manifest: NotifierManifest
}

export interface CardDeliveryOptions {
    store: Pick<ConnectionStore, 'getConnection'> &
        Pick<RunStore, 'amendJob'> &
        Pick<CardMessageStore, 'markCardSend' | 'recordCardMessage' | 'releaseCardMessage'>
    /** The connection's notifier, bound to it (11 §9); undefined when its connector posts no cards. */
    notifierFor: (connection: ConnectionRow, signal: AbortSignal) => CardNotifier | undefined
    clock: Clock
    /** Waits between two tries to write what was sent. A timer unless given. */
    wait?: (ms: number) => Promise<void>
    log: {
        warn(fields: object, message: string): void
        info?(fields: object, message: string): void
    }
}

/** A card that cannot be updated in place falls back to a thread, then to new messages (08 §11.2). */
export function feasibleMode(
    wanted: CardUpdateMode,
    channelMode: string,
    card: CardNotifier
): CardUpdateMode {
    const updates =
        channelMode === 'app' && card.manifest.supportsUpdate && card.notifier.update !== undefined

    if (wanted === 'in_place' && updates) {
        return 'in_place'
    }

    if (wanted !== 'new' && card.manifest.supportsThread) {
        return 'thread'
    }

    return 'new'
}

/** What a platform answers when it refused a message: it did not take it. */
const REFUSED = new Set([
    'auth_failed',
    'permission_denied',
    'not_found',
    'invalid_request',
    'conflict',
    'rate_limited'
])

/**
 * The platform may have the message though the call failed: anything after the request may have reached it
 * (a timeout, a 5xx, a broken or oversized answer, an answer without the message's name), unless the platform
 * plainly refused it. A connector says `sentToProvider: 'no'` for what failed before the message was sent
 * (signing in, a refused destination).
 */
export const mayHaveArrived = (error: unknown) =>
    // Anything else thrown (a connector's bug reading the answer) is no proof the message was not sent.
    !(error instanceof ConnectorError) || (error.options.sentToProvider !== 'no' && !refused(error))

/** The platform answered 4xx, or refused it by name: it did not take the message. */
const refused = (error: ConnectorError) =>
    REFUSED.has(error.code) ||
    (error.options.providerStatus !== undefined &&
        error.options.providerStatus >= 400 &&
        error.options.providerStatus < 500)

/** An update that failed in a way that may pass: the same edit again is safe, so it is retried. */
export class RepeatableUpdate extends Error {
    readonly error: unknown

    constructor(error: unknown) {
        super('A release card could not be updated, and is tried again.')
        this.name = 'RepeatableUpdate'
        this.error = error
    }
}

/** The message is gone, or Grant may no longer edit it: post the card again (the connector's hint says so). */
const cannotUpdate = (error: unknown) =>
    error instanceof ConnectorError && (error.code === 'not_found' || error.code === 'permission_denied')

export type Outcome =
    | { kind: 'done' | 'skipped' }
    /** `moved`: the release's event changed since a new card's job routed it, which routes it again. */
    | { kind: 'busy' | 'moved'; channel: string }
    /**
     * `unrecorded`: the card went out but could not be recorded, so nothing may send it again. `repeatable`:
     * an edit that may pass, retried whatever the error says of a send (editing again is safe).
     */
    | { kind: 'failed' | 'unrecorded'; channel: string; error: unknown; repeatable?: boolean }

/** What was sent, and is to be written down. */
export interface Sent {
    ref: MessageRef | null
    record: Omit<CardRecord, 'id' | 'holder' | 'now'>
}

/** A notifier that can edit a message it posted. */
type Editing = Notifier & { update: NonNullable<Notifier['update']> }

export const editing = (notifier: Notifier): notifier is Editing => notifier.update !== undefined

/** One card about to be sent, under its lease. */
export interface CardSend {
    scope: { orgId: string }
    channel: Channel
    card: CardNotifier
    leased: CardMessageRow
    holder: string
    /** The job for a new card; undefined for a job that asks for none. */
    anew: JobRow | undefined
    event: string
    /** What a post carries, and where: what a later holder looks for in the card's `lapsedSend`. */
    carried: string
    /** What a post marks on the card before it goes. */
    posting: string
    target: Parameters<Notifier['post']>[0]
    message: RenderedMessage
    updateMode: CardUpdateMode
    threadKey: string
    /** The record of what was sent; `ref` is null when the platform did not say where it is. */
    record: (ref: MessageRef | null) => Sent
}

export function cardDelivery(options: CardDeliveryOptions) {
    const { store, clock, log, wait = timerWait } = options

    /** The channel's connection and its notifier; throws, in words for the user, where it cannot get cards. */
    async function channelCard(scope: { orgId: string }, channel: Channel, signal: AbortSignal) {
        if (!channel.connection) {
            throw new PermanentJobError(
                'channel_unsupported',
                `Channel ${channel.id} has no connection; channels without one cannot get cards yet.`
            )
        }

        const connection = await store.getConnection(scope, channel.connection)

        if (!connection || connection.status === 'disabled') {
            throw new PermanentJobError(
                'connection_unavailable',
                `The connection of channel ${channel.id} is ${connection ? 'turned off' : 'gone'}; choose another one for the channel.`
            )
        }

        const card = options.notifierFor(connection, signal)

        if (!card) {
            throw new PermanentJobError(
                'channel_unsupported',
                `${connection.kind} connections cannot post cards yet; channel ${channel.id} gets none.`
            )
        }

        if (channel.kind !== card.manifest.platform) {
            throw new PermanentJobError(
                'channel_unsupported',
                `Channel ${channel.id} is a ${channel.kind} channel, but its connection posts to ${card.manifest.platform}; choose a ${channel.kind} connection for it.`
            )
        }

        return { connection, card }
    }

    /** Writes on a new card's job how far this attempt got. False when the job is no longer this attempt's. */
    function note(job: JobRow, more: { refused?: number; recorded?: true } = {}) {
        const payload = { ...(job.payload as object), posting: job.attempts, ...more }

        return store.amendJob(job.id, job.attempts, payload, clock.now())
    }

    /** Notes that the job is about to post, and throws unless that is written: nothing is then sent. */
    async function notePosting(job: JobRow) {
        let noted: boolean

        try {
            noted = await note(job)
        } catch (error) {
            // The write may stand, only its answer lost: said after it, so that a retry still posts.
            const unnoted = 'could not note that a card was not sent, so no retry may post it'
            await noteAfter(job, { refused: job.attempts }, unnoted)
            throw error
        }

        if (!noted) {
            throw new ConnectorError(
                'unavailable',
                'The card was not posted: the job could not note that it was about to post it.',
                { retryable: true, sentToProvider: 'no' }
            )
        }
    }

    /** A note of what has happened, which stands whether or not it can be written. */
    async function noteAfter(job: JobRow, more: { refused?: number; recorded?: true }, unnoted: string) {
        try {
            if (!(await note(job, more))) log.warn({ jobId: job.id }, unnoted)
        } catch (error) {
            log.warn({ jobId: job.id, thrown: errorFields(error) }, unnoted)
        }
    }

    /**
     * The two ways to send a card. Each gives what to record; undefined when there is nothing to send, `busy`
     * when the lease was lost before anything went out.
     */
    function cardSender({
        scope,
        channel,
        card,
        leased,
        holder,
        anew,
        event,
        carried,
        posting,
        target,
        message,
        updateMode,
        threadKey,
        record
    }: CardSend) {
        // A holder before this one let its lease lapse while posting this same build's card to this same
        // place: it may be there, unrecorded. Not sent again; the next event goes out as usual.
        const lapsed = () => {
            log.warn(
                { channel: channel.id, event },
                'a release card job stopped while sending this card and never recorded it; it is not sent again'
            )
            // No reference, as for a post that did not say where: the one in the row is not that card's.
            return record(null)
        }
        // Checked, and taken for a full term, right before anything is sent: a holder whose lease lapsed
        // may have been overtaken, and its card is older than the one now there.
        const keepLease = (mark: string | null) =>
            store.markCardSend(
                scope,
                leased.id,
                holder,
                mark,
                new Date(clock.now().getTime() + CARD_LEASE_MS)
            )
        const post = async () => {
            // To a job that asks for no new card, a new one that may be there carries its event all the same.
            if (!anew && (leased.lapsedSend === carried || leased.lapsedSend === `${NEW}${carried}`)) {
                return lapsed()
            }

            // Marked before every post, so a holder that cannot record it leaves word; an edit needs none.
            // Without the lease nothing is posted: the holder that has it posts.
            if (!(await keepLease(posting))) {
                return 'busy'
            }

            // Noted last thing before the call: from here on, a run of this job cannot tell if its card is out.
            if (anew) await notePosting(anew)

            try {
                return record(
                    await card.notifier.post(target, message, updateMode === 'thread' ? { threadKey } : {})
                )
            } catch (error) {
                if (!mayHaveArrived(error)) {
                    if (anew) {
                        const unnoted = 'could not note that a card was refused, so no retry posts it'
                        await noteAfter(anew, { refused: anew.attempts }, unnoted)
                    }
                    throw error
                }

                // It may be there: record the event without a reference, so no retry posts it again.
                log.warn(
                    {
                        channel: channel.id,
                        ...(error instanceof ConnectorError && { code: error.code }),
                        // The class, and the network's own code where there is one.
                        thrown: logFields(error)
                    },
                    'a release card may have been posted without the platform saying where; it is not posted again'
                )
                return record(null)
            }
        }
        /** Edits the card at `ref`, and posts it again where that one cannot be edited. */
        const edit = async (notifier: Editing, ref: MessageRef) => {
            if (!(await keepLease(null))) {
                return 'busy'
            }

            try {
                await notifier.update(ref, message)
                return record(ref)
            } catch (error) {
                if (cannotUpdate(error)) {
                    return post()
                }

                // The same edit again is safe, for what may pass: not a refusal, nor what its connector says
                // will not pass (an egress block, a too large answer).
                const passing =
                    !(error instanceof ConnectorError) || (error.options.retryable && !refused(error))

                throw passing ? new RepeatableUpdate(error) : error
            }
        }

        return { post, edit }
    }

    /**
     * Runs `send` for a leased card: what was sent is written down, and a card with nothing to send is given
     * back.
     */
    async function underLease(
        scope: { orgId: string },
        channel: string,
        cardId: string,
        holder: string,
        anew: JobRow | undefined,
        send: () => Promise<Sent | 'busy' | 'moved' | undefined>
    ): Promise<Outcome> {
        let sent: Awaited<ReturnType<typeof send>>

        try {
            sent = await send()
        } catch (error) {
            await giveBack(scope, cardId, holder)
            throw error
        }

        if (sent === 'busy') {
            return { kind: 'busy', channel }
        }

        if (!sent || sent === 'moved') {
            await giveBack(scope, cardId, holder)
            return sent ? { kind: 'moved', channel } : { kind: 'skipped' }
        }

        try {
            await record(scope, channel, { ...sent.record, id: cardId, holder })
        } catch (error) {
            // The lease is kept: it lapses on its own, after which a later event posts a new card.
            return { kind: 'unrecorded', channel, error }
        }

        if (anew) {
            const unnoted = 'could not note that a card was recorded, so a retry of its job ends as a failure'
            await noteAfter(anew, { recorded: true }, unnoted)
        }

        return { kind: 'done' }
    }

    /** Records what was sent, trying the write again: the post must not be repeated. */
    async function record(scope: { orgId: string }, channel: string, entry: Omit<CardRecord, 'now'>) {
        for (let attempt = 1; ; attempt += 1) {
            try {
                const recorded = await store.recordCardMessage(scope, { ...entry, now: clock.now() })

                if (!recorded && attempt > 1) {
                    // An earlier try may have been written, its answer lost: that try released the lease.
                    log.info?.(
                        { cardId: entry.id, channel },
                        'a release card was recorded on a try whose answer was lost, or after its lease lapsed'
                    )
                } else if (!recorded) {
                    log.warn(
                        { cardId: entry.id, channel, target: entry.target },
                        'a release card was sent after its lease lapsed; another card job may send it again'
                    )
                }
                return
            } catch (error) {
                if (attempt >= RECORD_ATTEMPTS) {
                    // Not a retry: the card went out, and a retry would post it again.
                    throw new PermanentJobError(
                        'card_not_recorded',
                        withCode(
                            'The card was sent but could not be recorded; the next event posts a new card. Check the database.',
                            error
                        ),
                        error
                    )
                }

                await wait(RECORD_RETRY_MS * 2 ** (attempt - 1))
            }
        }
    }

    /**
     * Gives the card back, trying the write again as `record` does: a mark left behind says that a post
     * which never left may be there, and that card would not be sent.
     */
    async function giveBack(scope: { orgId: string }, id: string, holder: string) {
        for (let attempt = 1; ; attempt += 1) {
            try {
                return await store.releaseCardMessage(scope, id, holder)
            } catch (error) {
                if (attempt >= RECORD_ATTEMPTS) {
                    log.warn(
                        { cardId: id, ...logFields(error) },
                        'could not give a card back; its lease lapses on its own, and if it had marked a post, that post is then taken as sent'
                    )
                    return
                }

                await wait(RECORD_RETRY_MS * 2 ** (attempt - 1))
            }
        }
    }

    return { channelCard, cardSender, underLease }
}
