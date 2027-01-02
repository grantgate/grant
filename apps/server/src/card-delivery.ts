// SPDX-License-Identifier: Apache-2.0
// How a card job sends a card (09 §7.1, D-09.34): under the card's lease it posts it, or edits the one that
// is there, writes down what it sent, and gives the card back. What a card says, and whether that is news, is
// for the job to say (release-cards.ts, run-cards.ts).
//
// A post that may have reached the platform without saying where is recorded by its event, so no retry posts
// that event twice.
//
// A chat that asks to slow down is not a failure of the card. That channel gets a job of its own, which waits
// without using up an attempt, for an hour from that first limit. The server sends the channel nothing
// meanwhile, and waits longer for each limit in a row that names no time.

import { createHash } from 'node:crypto'
import {
    type Channel,
    connectionRefusal,
    postsToWebhook,
    type TargetFault,
    targetFault
} from '@grantgate/config-model'
import {
    ConnectorError,
    type MessageRef,
    type Notifier,
    type NotifierManifest,
    type RenderedMessage
} from '@grantgate/connector-sdk'
import { type Clock, type IdGenerator, isPlainRefusal, type JobType } from '@grantgate/core'
import type {
    CardMessageRow,
    CardMessageStore,
    CardRecord,
    CardUpdateMode,
    ConnectionRow,
    ConnectionStore,
    JobFailure,
    JobRow,
    RunStore
} from '@grantgate/db'
import { errorFields, logFields, withCode } from './error-text.ts'
import { DeferJob, failureOf, PermanentJobError } from './jobs.ts'

/** How long a card job holds a card: longer than a job's time (JOB_TIMEOUT_MS), so it never lapses mid-post. */
export const CARD_LEASE_MS = 90_000
/** A card another job holds is tried again this much later, without using up an attempt. */
export const CARD_BUSY_RETRY_MS = 5000
/**
 * A card job queued longer ago than this is skipped: cards that late (jobs queued before anything posted
 * them, such as on an upgrade, or held up by a long outage) would flood a channel with old news.
 */
export const CARD_STALE_MS = 24 * 60 * 60_000
/** A chat that asks to slow down is waited for this long from its first limit: then the card is not sent. */
export const CARD_LIMITED_MS = 60 * 60_000
/** A limit that names no wait holds its channel twice as long for each in a row, up to this. */
export const CARD_LIMIT_BACKOFF_MAX_MS = 5 * 60_000
/** Recording what was posted is tried this many times: the post itself must not be repeated. */
const RECORD_ATTEMPTS = 5
/** Doubling from this: 0.2, 0.4, 0.8 and 1.6 s, long enough to outlast a database blip. */
const RECORD_RETRY_MS = 200

/** Marks what a new card's job is sending, so that no later job edits the card before it instead. */
export const NEW = 'new '

/** A wait that does not hold the process open. */
const timerWait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref())

/**
 * The channels that asked to slow down, and until when. In the memory of one process: another server learns
 * it from the chat itself.
 */
export function channelPace() {
    /** Each channel's hold, and how many limits it met since a send that went through. */
    const held = new Map<string, { until: number; inRow: number }>()
    // A webhook channel posts to the address under its name, which its project may keep of its own: projects
    // of one name and connection may post to different spaces, so none holds another's.
    const keyOf = (projectId: string, { connection, mode, target }: Channel) =>
        mode === 'webhook' ? `${connection} ${projectId} ${target}` : `${connection} ${target}`

    return {
        /** The chat refused a send for now: holds the channel, and says for how long. */
        limited(projectId: string, channel: Channel, now: number, asked?: number) {
            const key = keyOf(projectId, channel)
            const state = held.get(key) ?? { until: 0, inRow: 0 }

            // Sends already on their way when the chat first refused are one limit, not several.
            if (state.inRow === 0 || now >= state.until) state.inRow += 1
            const backoff = Math.min(CARD_LIMIT_BACKOFF_MAX_MS, CARD_BUSY_RETRY_MS * 2 ** (state.inRow - 1))
            state.until = Math.max(state.until, now + Math.max(CARD_BUSY_RETRY_MS, asked ?? backoff))
            held.set(key, state)

            return state.until - now
        },
        /** A send the chat took: the next limit counts as the first again. */
        sent(projectId: string, channel: Channel) {
            const state = held.get(keyOf(projectId, channel))
            if (state) state.inRow = 0
        },
        /** How long the channel is still to be left alone; 0 when it is not. */
        left(projectId: string, channel: Channel, now: number) {
            return Math.max(0, (held.get(keyOf(projectId, channel))?.until ?? 0) - now)
        }
    }
}

export type ChannelPace = ReturnType<typeof channelPace>

const askedToSlowDown = (error: unknown): error is ConnectorError =>
    error instanceof ConnectorError && error.code === 'rate_limited'

export interface CardNotifier {
    notifier: Notifier
    manifest: NotifierManifest
    /** A failure of a send as it may be kept and logged, without a credential it may quote. */
    withheld?: (error: unknown) => unknown
}

/** The webhook channel a card is about to be sent to: whose it is, and the name of its address. */
export interface WebhookTarget {
    projectId: string
    name: string
}

export interface CardDeliveryOptions {
    store: Pick<ConnectionStore, 'getConnection'> &
        Pick<RunStore, 'enqueue' | 'amendJob'> &
        Pick<
            CardMessageStore,
            'markCardSend' | 'recordCardMessage' | 'releaseCardMessage' | 'redrawIfRestored'
        >
    /**
     * The connection's notifier, bound to it (11 §9); undefined when its connector posts no cards. With
     * `webhook`, the address that name holds is the project's own where it keeps one.
     */
    notifierFor: (
        connection: ConnectionRow,
        signal: AbortSignal,
        webhook?: WebhookTarget
    ) => CardNotifier | undefined
    clock: Clock
    ids: IdGenerator
    /** What the logs call a card, such as `run card`. A release card unless given. */
    noun?: string
    /** Shared by the card jobs of a server, so that each heeds what another was asked. */
    pace?: ChannelPace
    /** Waits between two tries to write what was sent. A timer unless given. */
    wait?: (ms: number) => Promise<void>
    log: {
        warn(fields: object, message: string): void
        info?(fields: object, message: string): void
    }
}

/** A channel's notifier, or the first thing that keeps the channel from getting a card now. */
export type Reached =
    | { ok: true; connection: ConnectionRow; card: CardNotifier }
    | { ok: false; why: TargetFault | 'no_connection' | 'connection_gone' | 'connection_off' | 'not_allowed' }
    | { ok: false; why: 'cannot_post'; kind: string }
    | { ok: false; why: 'other_platform'; platform: string }
    | { ok: false; why: 'held'; left: number }

/** Whether a channel can get a card: asked by the card jobs, and by a test of the channel. */
export async function channelReach(
    {
        store,
        notifierFor,
        clock,
        pace
    }: Pick<CardDeliveryOptions, 'notifierFor' | 'clock'> & {
        store: Pick<ConnectionStore, 'getConnection'>
        pace: ChannelPace
    },
    scope: { orgId: string },
    projectId: string,
    channel: Channel,
    signal: AbortSignal
): Promise<Reached> {
    // Before anything is read or asked: a target the channel does not take may be a credential.
    const fault = targetFault(channel)
    if (fault) return { ok: false, why: fault }
    if (!channel.connection) return { ok: false, why: 'no_connection' }

    const connection = await store.getConnection(scope, channel.connection)

    if (!connection) return { ok: false, why: 'connection_gone' }
    if (connection.status === 'disabled') return { ok: false, why: 'connection_off' }

    // A channel is of no environment, so only which projects may use the connection is asked.
    if (connectionRefusal(connection, projectId, 'not_judged')) return { ok: false, why: 'not_allowed' }

    const webhook = channel.mode === 'webhook' ? { projectId, name: channel.target } : undefined
    const card = notifierFor(connection, signal, webhook)

    if (!card) return { ok: false, why: 'cannot_post', kind: connection.kind }

    if (channel.kind !== card.manifest.platform) {
        return { ok: false, why: 'other_platform', platform: card.manifest.platform }
    }

    const left = pace.left(projectId, channel, clock.now().getTime())

    return left > 0 ? { ok: false, why: 'held', left } : { ok: true, connection, card }
}

/** Holds the channel where the chat asked for that; the failure then says for how long. */
export function heed(pace: ChannelPace, projectId: string, channel: Channel, now: number, error: unknown) {
    if (!askedToSlowDown(error)) return error

    return error.amended({ retryAfterMs: pace.limited(projectId, channel, now, error.options.retryAfterMs) })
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

/**
 * The platform did not take the message. Of a `4xx`, only a plain refusal says so: a proxy's 408, say, may
 * come after it passed the message on. Else the connector's code says.
 */
const refused = (error: ConnectorError) => {
    const status = error.options.providerStatus

    return status !== undefined && status >= 400 && status < 500
        ? isPlainRefusal(status)
        : REFUSED.has(error.code)
}

/** An update that failed in a way that may pass: the same edit again is safe, so it is retried. */
export class RepeatableUpdate extends Error {
    readonly error: unknown

    constructor(error: unknown) {
        super('A card could not be updated, and is tried again.')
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

/** What a new card's job writes on itself about how far it got. */
interface Noted {
    refused?: number
    recorded?: true
    limitedSince?: number
}

/** What was sent, and is to be written down. */
export interface Sent {
    ref: MessageRef | null
    /** Drawn for an archived project, so with nothing to press. */
    drawnArchived?: boolean
    record: Omit<CardRecord, 'id' | 'holder' | 'now'>
}

/** A notifier that can edit a message it posted. */
type Editing = Notifier & { update: NonNullable<Notifier['update']> }

export const editing = (notifier: Notifier): notifier is Editing => notifier.update !== undefined

/** One card about to be sent, under its lease. */
export interface CardSend {
    scope: { orgId: string }
    projectId: string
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
    /** Whether a card that cannot be edited is posted anew: not one that is only kept up to date. */
    reposts: boolean
}

/** The id of a job that another queues: the same however often that other runs, so it is queued once. */
export function derivedJobId(type: string, job: string, purpose: string) {
    const hex = createHash('sha256').update(`${type}\n${job}\n${purpose}`).digest('hex')

    // Written as a UUID of version 8 (RFC 9562), for a column that holds UUIDs.
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** What differs between two jobs when not every channel was done. */
export interface Unfinished {
    /** The job that takes channels from this one. */
    type: JobType
    payload: (channels: string[]) => object
    /** Why the job waits. */
    busy: string
    moved?: string
    /** Set for the job of a new card: it has one channel, which waits for its chat in that job. */
    anew?: boolean
    /** Of the job that takes them; 0 unless given. */
    priority?: number
}

export function cardDelivery(options: CardDeliveryOptions) {
    const { store, clock, ids, log, wait = timerWait, noun = 'release card', pace = channelPace() } = options

    /** The channel's connection and its notifier; throws, in words for the user, where it cannot get cards. */
    async function channelCard(
        scope: { orgId: string },
        projectId: string,
        channel: Channel,
        signal: AbortSignal
    ) {
        const reached = await channelReach({ ...options, pace }, scope, projectId, channel, signal)

        if (reached.ok) return reached

        switch (reached.why) {
            case 'url': {
                // A channel of Google Chat that posts as the app, as one without a `mode` does, is told of a
                // space.
                const instead = postsToWebhook(channel)
                    ? 'the name of the secret that holds the webhook URL'
                    : channel.kind === 'google_chat'
                      ? 'the space’s name, such as spaces/AAAA. To post through the webhook instead, set “How it posts” to “Through an incoming webhook” and write the name of the secret that holds its URL'
                      : 'where the channel posts, without a URL'
                throw new PermanentJobError(
                    'channel_unsupported',
                    `Channel ${channel.id} has a URL written as its target, so nothing is sent to it. Replace it with ${instead}. The URL is written in the configuration, so replace that webhook in the chat too.`
                )
            }
            case 'secret':
                throw new PermanentJobError(
                    'channel_unsupported',
                    `The target of channel ${channel.id} is not the name of a secret, so nothing is sent to it. Write the name of the secret that holds the webhook URL, such as RELEASE_HOOK_URL, and publish.`
                )
            case 'space':
                throw new PermanentJobError(
                    'channel_unsupported',
                    `The target of channel ${channel.id} is not a Google Chat space name, so nothing is sent to it. Write one such as spaces/AAAA, and publish.`
                )
            case 'no_connection':
                throw new PermanentJobError(
                    'channel_unsupported',
                    `Channel ${channel.id} has no connection; channels without one cannot get cards yet.`
                )
            case 'connection_gone':
            case 'connection_off':
                throw new PermanentJobError(
                    'connection_unavailable',
                    `The connection of channel ${channel.id} is ${reached.why === 'connection_off' ? 'turned off' : 'gone'}; choose another one for the channel.`
                )
            case 'not_allowed':
                throw new PermanentJobError(
                    'connection_not_allowed',
                    `The project may not use the connection of channel ${channel.id}; choose another one for the channel, or ask an owner or admin of the organization to allow the project.`
                )
            case 'cannot_post':
                throw new PermanentJobError(
                    'channel_unsupported',
                    `${reached.kind} connections cannot post cards yet; channel ${channel.id} gets none.`
                )
            case 'other_platform':
                throw new PermanentJobError(
                    'channel_unsupported',
                    `Channel ${channel.id} is a ${channel.kind} channel, but its connection posts to ${reached.platform}; choose a ${channel.kind} connection for it.`
                )
            case 'held':
                throw new ConnectorError(
                    'rate_limited',
                    'The chat asked to slow down; the card is sent once that time has passed.',
                    { retryable: true, sentToProvider: 'no', retryAfterMs: reached.left }
                )
        }
    }

    /** Writes on a new card's job how far this attempt got. False when the job is no longer this attempt's. */
    function note(job: JobRow, more: Noted = {}) {
        // A wait gives the job its attempt back, so what an earlier post of this attempt learnt is dropped.
        const { refused: _, ...noted } = job.payload as { refused?: number }
        const payload = { ...noted, posting: job.attempts, ...more }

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
    async function noteAfter(job: JobRow, more: Noted, unnoted: string) {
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
        projectId,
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
        record,
        reposts
    }: CardSend) {
        // A holder before this one let its lease lapse while posting this same build's card to this same
        // place: it may be there, unrecorded. Not sent again; the next event goes out as usual.
        const lapsed = () => {
            log.warn(
                { channel: channel.id, card: leased.cardKey, event },
                `a ${noun} job stopped while sending this card and never recorded it; it is not sent again`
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
                const options = updateMode === 'thread' ? { threadKey } : {}
                const ref = await card.notifier.post(target, message, options)
                pace.sent(projectId, channel)

                return record(ref)
            } catch (thrown) {
                const error = heed(
                    pace,
                    projectId,
                    channel,
                    clock.now().getTime(),
                    card.withheld?.(thrown) ?? thrown
                )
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
                        card: leased.cardKey,
                        ...(error instanceof ConnectorError && { code: error.code }),
                        // The class, and the network's own code where there is one.
                        thrown: logFields(error)
                    },
                    `a ${noun} may have been posted without the platform saying where; it is not posted again`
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
                pace.sent(projectId, channel)

                return record(ref)
            } catch (thrown) {
                const error = heed(
                    pace,
                    projectId,
                    channel,
                    clock.now().getTime(),
                    card.withheld?.(thrown) ?? thrown
                )
                if (cannotUpdate(error)) {
                    if (reposts) return post()

                    log.warn(
                        { channel: channel.id, card: leased.cardKey, event, ...logFields(error) },
                        `a ${noun} could not be updated, and none is posted for this`
                    )
                    // Written down without its reference, so that no later change tries that message again.
                    return record(null)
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
        leased: CardMessageRow,
        holder: string,
        anew: JobRow | undefined,
        send: () => Promise<Sent | 'busy' | 'moved' | undefined>
    ): Promise<Outcome> {
        const { id, cardKey } = leased
        let sent: Awaited<ReturnType<typeof send>>

        try {
            sent = await send()
        } catch (error) {
            await giveBack(scope, leased, holder)
            throw error
        }

        if (sent === 'busy') {
            return { kind: 'busy', channel }
        }

        if (!sent || sent === 'moved') {
            await giveBack(scope, leased, holder)
            return sent ? { kind: 'moved', channel } : { kind: 'skipped' }
        }

        try {
            await record(scope, { channel, card: cardKey }, { ...sent.record, id, holder })
        } catch (error) {
            // The lease is kept: it lapses on its own, after which a later event posts a new card.
            return { kind: 'unrecorded', channel, error }
        }

        // Asked after the record: a restore made until then did not see this card.
        // A job that stops between the two leaves the card as it was drawn.
        if (sent.drawnArchived) await redrawIfRestored(scope, id, channel)

        if (anew) {
            const unnoted = 'could not note that a card was recorded, so a retry of its job ends as a failure'
            await noteAfter(anew, { recorded: true }, unnoted)
        }

        return { kind: 'done' }
    }

    /** The card is out and recorded either way: a failure here is said, and fails no job. */
    async function redrawIfRestored(scope: { orgId: string }, cardId: string, channel: string) {
        try {
            await store.redrawIfRestored(scope, cardId, clock.now(), ids.next())
        } catch (error) {
            log.warn(
                { cardId, channel, ...logFields(error) },
                `a ${noun} drawn for an archived project could not be checked for a restore made meanwhile`
            )
        }
    }

    /** Records what was sent, trying the write again: the post must not be repeated. */
    async function record(
        scope: { orgId: string },
        named: { channel: string; card: string },
        entry: Omit<CardRecord, 'now'>
    ) {
        for (let attempt = 1; ; attempt += 1) {
            try {
                const recorded = await store.recordCardMessage(scope, { ...entry, now: clock.now() })

                if (!recorded && attempt > 1) {
                    // An earlier try may have been written, its answer lost: that try released the lease.
                    log.info?.(
                        { cardId: entry.id, ...named },
                        `a ${noun} was recorded on a try whose answer was lost, or after its lease lapsed`
                    )
                } else if (!recorded) {
                    log.warn(
                        { cardId: entry.id, ...named, target: entry.target },
                        `a ${noun} was sent after its lease lapsed; another card job may send it again`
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
    async function giveBack(scope: { orgId: string }, { id, cardKey }: CardMessageRow, holder: string) {
        for (let attempt = 1; ; attempt += 1) {
            try {
                return await store.releaseCardMessage(scope, id, holder)
            } catch (error) {
                if (attempt >= RECORD_ATTEMPTS) {
                    log.warn(
                        { cardId: id, card: cardKey, ...logFields(error) },
                        'could not give a card back; its lease lapses on its own, and if it had marked a post, that post is then taken as sent'
                    )
                    return
                }

                await wait(RECORD_RETRY_MS * 2 ** (attempt - 1))
            }
        }
    }

    /** Sends to one channel: what it throws is that channel's failure alone. */
    async function attempt(channel: string, send: () => Promise<Outcome>): Promise<Outcome> {
        try {
            return await send()
        } catch (error) {
            return error instanceof RepeatableUpdate
                ? { kind: 'failed', channel, error: error.error, repeatable: true }
                : { kind: 'failed', channel, error }
        }
    }

    function logFailure(job: JobRow, channel: string, failure: JobFailure, error: unknown) {
        log.warn(
            { jobId: job.id, channel, ...failure, thrown: errorFields(error) },
            `a ${noun} could not be sent to a channel`
        )
    }

    /**
     * The job's outcome from every channel's (09 D-09.34): each failure is logged; one that may pass is
     * retried (channels already done skip on the retry); a channel another job holds is waited for without
     * using up an attempt; one whose chat asked to slow down is moved to a job of its own, which waits so
     * until `CARD_LIMITED_MS` after that first limit; one that will not pass fails the job for good once the
     * others are done. With a channel waited for and
     * one that will not pass, those waited for go to a job of their own: waiting uses up no attempt, so a job
     * that waited would ask the channel that refused again on every look. A card that went out unrecorded is
     * different: its lease is kept, so a job that waits does not send it again.
     */
    async function finish(job: JobRow, signal: AbortSignal, outcomes: Outcome[], unfinished: Unfinished) {
        // Stopped (shutdown, out of time): what failed was cut short, not refused, so the job is stopped as
        // told and tried again, not failed for good.
        const wasCutShort = (outcome: Outcome) =>
            outcome.kind === 'failed' &&
            (outcome.error === signal.reason ||
                (outcome.error instanceof ConnectorError && outcome.error.code === 'cancelled'))

        if (signal.aborted && outcomes.some(wasCutShort)) {
            // Tried again whatever else happened: the retry sends what was cut short. A card that went out
            // unrecorded keeps its lease, which the retry cannot take; once it lapses, `lapsedSend` says what
            // was being sent, and it is skipped.
            // The rest is not reached: what failed for reasons of its own is said here.
            for (const outcome of outcomes) {
                if ((outcome.kind === 'failed' || outcome.kind === 'unrecorded') && !wasCutShort(outcome)) {
                    logFailure(job, outcome.channel, failureOf(outcome.error), outcome.error)
                }
            }

            throw signal.reason
        }

        const failed = outcomes.filter(
            (outcome): outcome is Extract<Outcome, { error: unknown }> =>
                outcome.kind === 'failed' || outcome.kind === 'unrecorded'
        )
        const failures = failed.map((outcome) => ({ ...outcome, failure: failureOf(outcome.error) }))

        for (const { channel, failure, error } of failures) {
            logFailure(job, channel, failure, error)
        }

        const said = failures.map(({ channel, failure }) => `${channel}: ${failure.message}`).join('; ')

        const waitAsked = (error: unknown) =>
            error instanceof ConnectorError ? (error.options.retryAfterMs ?? 0) : 0
        const pauseOf = ({ error }: { error: unknown }) => Math.max(CARD_BUSY_RETRY_MS, waitAsked(error))

        // A channel waits for its chat in a job of its own: a new card's, or the one it is moved to at its
        // first limit. `limitedSince` on that job's payload is when that was.
        const noted = (job.payload as { limitedSince?: unknown }).limitedSince
        const since = typeof noted === 'number' ? noted : undefined
        const own = unfinished.anew === true || since !== undefined
        const now = clock.now().getTime()
        const slowed = failures.filter(({ kind, error }) => kind === 'failed' && askedToSlowDown(error))
        const limited = slowed.filter((each) => now + pauseOf(each) - (since ?? now) <= CARD_LIMITED_MS)

        for (const each of own ? [] : limited) {
            await store.enqueue({
                id: derivedJobId(unfinished.type, job.id, `limited\n${each.channel}`),
                orgId: job.orgId,
                type: unfinished.type,
                payload: { ...unfinished.payload([each.channel]), limitedSince: now },
                runAt: new Date(now + pauseOf(each)),
                priority: unfinished.priority,
                onDuplicate: 'once'
            })
        }

        // What is this job's to see to: a channel moved out is its new job's, attempts and all.
        const others = failures.filter((each) => !limited.includes(each))
        const retryable = others.filter(
            (each) => !slowed.includes(each) && (each.failure.retryable || each.repeatable)
        )
        const retryAfterMs = Math.max(0, ...retryable.map(({ error }) => waitAsked(error)))

        if (retryable.length > 0) {
            const first = retryable[0]?.error

            // None of these reached a platform: a post that may have is recorded as sent (mayHaveArrived),
            // and failureOf keeps no retry for a connector error that may have been sent. A card that went out
            // unrecorded is not sent again by the retry: its lease is kept, and once it lapses, what it was
            // sending is known (`lapsedSend`), so the retry skips it.
            throw new ConnectorError(
                first instanceof ConnectorError ? first.code : 'unknown',
                `The card could not be sent to ${retryable.length} channel(s) yet: ${said}`,
                { retryable: true, sentToProvider: 'no', ...(retryAfterMs > 0 && { retryAfterMs }) },
                first
            )
        }

        const busy = outcomes.flatMap((outcome) => (outcome.kind === 'busy' ? [outcome.channel] : []))
        const moved = outcomes.flatMap((outcome) => (outcome.kind === 'moved' ? [outcome.channel] : []))
        const held = own ? limited : []
        const again = new Date(now + (held.length > 0 ? Math.max(...held.map(pauseOf)) : CARD_BUSY_RETRY_MS))
        const waiting = [...new Set([...busy, ...moved, ...held.map(({ channel }) => channel)])]
        const dead = others

        // The hour of a new card's job starts here: it was queued before the chat was asked.
        if (unfinished.anew && since === undefined && held.length > 0) {
            const unnoted = 'could not note when a chat first asked a new card to wait'
            await noteAfter(job, { refused: job.attempts, limitedSince: now }, unnoted)
        }

        if (waiting.length > 0 && !dead.some((failure) => failure.kind === 'failed')) {
            const why = (moved.length > 0 && unfinished.moved) || unfinished.busy

            throw new DeferJob(again, held.length > 0 ? 'The chat asked to slow down.' : why)
        }

        if (dead.length > 0) {
            if (waiting.length > 0) {
                await store.enqueue({
                    id: ids.next(),
                    orgId: job.orgId,
                    type: unfinished.type,
                    payload: unfinished.payload(waiting),
                    runAt: again,
                    priority: unfinished.priority
                })
            }

            const unrecorded = dead.find((failure) => failure.kind === 'unrecorded')
            const late =
                slowed.length > limited.length
                    ? ' The chat still asks to slow down, and the next try would be over an hour after it first did, so the card is not sent.'
                    : ''

            // The code and the cause are of one channel: a card out and unrecorded matters most.
            throw new PermanentJobError(
                unrecorded ? 'card_not_recorded' : 'card_not_sent',
                `The card could not be sent or recorded: ${said}${late}`,
                (unrecorded ?? dead[0])?.error
            )
        }
    }

    return { channelCard, cardSender, underLease, attempt, finish }
}
