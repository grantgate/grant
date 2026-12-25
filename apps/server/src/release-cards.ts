// SPDX-License-Identifier: Apache-2.0
// The `notify.card` job for releases (09 §7.1, 08): renders a release's card for each channel its event is
// routed to, and posts it there, or updates the card already there (D-09.34).
//
// A card is leased before the release is read for it, so one job at a time posts or updates it, and a job
// whose event changed meanwhile leaves the card to the job the change queued. A post that may have reached
// the platform without saying where is recorded by its event, so no retry posts that event twice.
//
// A job's payload may name `channels`: it then sends to those of the routed channels only (see `settle`).
//
// A job with `newCard` asks for the card to be posted again though one is there. It posts nothing itself: it
// queues one job that holds the channels routed then (`holdChannels`), which queues one job for each
// (`fanOut`). So the channels are those of its first run. A channel's job notes on itself that it is about to
// post, and then what it learnt: run again, it posts only if nothing of its own can be out. One card too few,
// said as a failure, rather than two. A job that asks for no new card waits while one for its release is
// still on the way (`newCardJobKey`).

import { createHash } from 'node:crypto'
import { renderCard } from '@grantgate/card-model'
import type { CardEvent, Channel, ChannelMode, ProjectConfig } from '@grantgate/config-model'
import { parseConfig } from '@grantgate/config-model'
import {
    ConnectorError,
    type MessageRef,
    type Notifier,
    type NotifierManifest,
    type RenderedMessage
} from '@grantgate/connector-sdk'
import {
    type Clock,
    type IdGenerator,
    newCardJobKey,
    projectNamespace,
    RELEASE_CARD_JOB,
    releaseButtons,
    releaseCardEvent,
    releaseCardInput,
    releaseCardKey,
    releaseEventNamespace,
    routeEvent,
    selectCardTemplate
} from '@grantgate/core'
import type {
    CardMessageRow,
    CardMessageStore,
    CardRecord,
    CardUpdateMode,
    ConfigStore,
    ConnectionRow,
    ConnectionStore,
    JobFailure,
    JobRow,
    ProjectRow,
    ReleaseStore,
    RunStore
} from '@grantgate/db'
import { errorFields, logFields, withCode } from './error-text.ts'
import { DeferJob, failureOf, type JobHandler, PermanentJobError } from './jobs.ts'
import { releaseRecommendations } from './release-recommendations.ts'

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

/** A wait that does not hold the process open. */
const timerWait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref())

export interface CardNotifier {
    notifier: Notifier
    manifest: NotifierManifest
}

export interface ReleaseCardOptions {
    store: Pick<ReleaseStore, 'getRelease'> &
        Pick<ConfigStore, 'getProject' | 'getPublished'> &
        Pick<ConnectionStore, 'getConnection'> &
        Pick<RunStore, 'enqueue' | 'amendJob' | 'hasOpenJob'> &
        Omit<CardMessageStore, 'listCardMessages'>
    /** The connection's notifier, bound to it (11 §9); undefined when its connector posts no cards. */
    notifierFor: (connection: ConnectionRow, signal: AbortSignal) => CardNotifier | undefined
    /** GRANT_BASE_URL. */
    baseUrl: string
    /** Set only where a run that is started is also sent: without it no card has a button to press. */
    runActions?: boolean
    clock: Clock
    ids: IdGenerator
    /** Waits between two tries to write what was sent. A timer unless given. */
    wait?: (ms: number) => Promise<void>
    log: {
        warn(fields: object, message: string): void
        info?(fields: object, message: string): void
    }
}

/**
 * The id of a job for a new card that another queues, for one channel or for none: the same however often
 * that other runs, so that it is queued once.
 */
function queuedBy(job: string, channel: string) {
    const hex = createHash('sha256').update(`${RELEASE_CARD_JOB}\n${job}\n${channel}`).digest('hex')

    // Written as a UUID of version 8 (RFC 9562), for a column that holds UUIDs.
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

const NOT_ROUTED =
    'a new release card was asked for, and the release is no longer routed to this channel: none is posted'
const NO_CARD = 'a new release card was asked for, and the release has no card now: none is posted'
/** Marks what a new card's job is sending, so that no later job edits the card before it instead. */
const NEW = 'new '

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
class RepeatableUpdate extends Error {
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

type Outcome =
    | { kind: 'done' | 'skipped' }
    /** `moved`: the release's event changed since a new card's job routed it, which routes it again. */
    | { kind: 'busy' | 'moved'; channel: string }
    /**
     * `unrecorded`: the card went out but could not be recorded, so nothing may send it again. `repeatable`:
     * an edit that may pass, retried whatever the error says of a send (editing again is safe).
     */
    | { kind: 'failed' | 'unrecorded'; channel: string; error: unknown; repeatable?: boolean }

interface Routed {
    releaseId: string
    event: CardEvent
    project: ProjectRow
    config: ProjectConfig
    revision: number
    revisionId: string
    signal: AbortSignal
    /** One channel's job for a new card; undefined for a job that asks for none. */
    anew: JobRow | undefined
}

export function releaseCardHandler(options: ReleaseCardOptions): JobHandler {
    const { store, clock, ids, log, wait = timerWait } = options

    return async (job, { signal }) => {
        const payload = (job.payload ?? {}) as {
            releaseId?: unknown
            channels?: unknown
            newCard?: unknown
            split?: unknown
            posting?: unknown
            refused?: unknown
            recorded?: unknown
        }
        const { releaseId, newCard, split, posting, refused, recorded } = payload
        const only = payload.channels

        if (typeof releaseId !== 'string' || !job.orgId) {
            throw new PermanentJobError('invalid_payload', 'A notify.card job names no release.')
        }

        if (only !== undefined && !Array.isArray(only)) {
            throw new PermanentJobError('invalid_payload', 'A notify.card job names its channels wrongly.')
        }

        // A new card's job asks, naming no channel; holds the channels to post to (`split`); or posts to one.
        const named = (ids: unknown) => Array.isArray(ids) && ids.every((id) => typeof id === 'string')

        if (
            (newCard !== undefined && typeof newCard !== 'boolean') ||
            (split !== undefined && (!newCard || only !== undefined || !named(split))) ||
            (newCard && only !== undefined && only.length !== 1) ||
            (recorded !== undefined && typeof recorded !== 'boolean') ||
            [posting, refused].some((attempt) => attempt !== undefined && !Number.isInteger(attempt))
        ) {
            throw new PermanentJobError('invalid_payload', 'A notify.card job asks for a new card wrongly.')
        }

        // A new card's job run again goes by what it noted on itself, and by nothing else.
        if (recorded) {
            return
        }

        if (posting !== undefined && refused !== posting) {
            throw new PermanentJobError(
                'card_not_recorded',
                'An earlier run of this job may have posted the card, so it is not posted again. A later event brings the chat up to date.'
            )
        }

        if (clock.now().getTime() - job.createdAt.getTime() > CARD_STALE_MS) {
            log.warn(
                { jobId: job.id, releaseId, queuedAt: job.createdAt },
                'skipped a release card job queued over a day ago; the card would be old news'
            )
            return
        }

        const scope = { orgId: job.orgId }
        const release = await store.getRelease(scope, releaseId)
        const event = release && releaseCardEvent(release.status)

        if (!release || !event) {
            if (newCard) log.warn({ jobId: job.id, releaseId }, NO_CARD)
            return
        }

        if (split) {
            return fanOut(job, scope, releaseId, split as string[])
        }

        // A new card on its way shows this write too: posted after this job's, a build would get two.
        if (!newCard && (await store.hasOpenJob(scope, newCardJobKey(releaseId)))) {
            const again = new Date(clock.now().getTime() + CARD_BUSY_RETRY_MS)

            throw new DeferJob(again, 'A new card for this release is being posted.')
        }

        const project = await store.getProject(release.projectId)
        const published = await store.getPublished(release.projectId)

        if (!project || !published || published.number === null) {
            return
        }

        const config = parseConfig(published.document).config

        if (!config) {
            throw new PermanentJobError(
                'invalid_config',
                `The published configuration of ${project.slug} cannot be read, so its cards cannot be rendered.`
            )
        }

        const routed = routeEvent(config, {
            event: releaseEventNamespace(release, config, event),
            project: projectNamespace(project, config),
            now: clock.now()
        })

        for (const failed of routed.failed) {
            log.warn(
                // The code or class only: the engine's message can quote the values the condition read.
                {
                    project: project.slug,
                    route: failed.routeId,
                    code: failed.code,
                    errorName: failed.errorName
                },
                'a route of a release card could not be evaluated and was left out; check its condition'
            )
        }

        if (newCard && !only) {
            return holdChannels(job, scope, releaseId, routed.channels)
        }

        const context: Routed = {
            releaseId,
            event,
            project,
            config,
            revision: published.number,
            revisionId: published.id,
            signal,
            anew: newCard ? job : undefined
        }
        const outcomes: Outcome[] = []

        for (const channel of routed.channels) {
            if (only && !only.includes(channel.id)) {
                continue
            }

            try {
                outcomes.push(await deliver(job, channel, context))
            } catch (error) {
                outcomes.push(
                    error instanceof RepeatableUpdate
                        ? { kind: 'failed', channel: channel.id, error: error.error, repeatable: true }
                        : { kind: 'failed', channel: channel.id, error }
                )
            }
        }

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
            // `settle` is not reached: what failed for reasons of its own is said here.
            for (const outcome of outcomes) {
                if ((outcome.kind === 'failed' || outcome.kind === 'unrecorded') && !wasCutShort(outcome)) {
                    logFailure(job, outcome.channel, failureOf(outcome.error), outcome.error)
                }
            }

            throw signal.reason
        }

        if (context.anew && outcomes.length === 0) {
            log.warn({ jobId: job.id, releaseId, channel: (only as string[])[0] }, NOT_ROUTED)
        }

        await settle(job, releaseId, outcomes)
    }

    /**
     * Queues the one job that holds the channels as routed now. Run again it adds none, whatever the routing
     * says by then: a channel renamed since would otherwise get the card a second time.
     */
    async function holdChannels(
        job: JobRow,
        scope: { orgId: string },
        releaseId: string,
        channels: readonly Channel[]
    ) {
        if (channels.length === 0) return

        await queueOnce(job, scope, '', { releaseId, newCard: true, split: channels.map(({ id }) => id) })
    }

    /** Queues the job that posts a new card to each channel. Run again, it adds none. */
    async function fanOut(
        job: JobRow,
        scope: { orgId: string },
        releaseId: string,
        channels: readonly string[]
    ) {
        for (const id of channels) {
            await queueOnce(job, scope, id, { releaseId, newCard: true, channels: [id] })
        }
    }

    async function queueOnce(
        job: JobRow,
        scope: { orgId: string },
        channel: string,
        payload: { releaseId: string; newCard: true; split?: string[]; channels?: string[] }
    ) {
        const id = queuedBy(job.id, channel)

        await store.enqueue({
            id,
            orgId: scope.orgId,
            type: RELEASE_CARD_JOB,
            payload,
            runAt: clock.now(),
            dedupeKey: newCardJobKey(payload.releaseId, id),
            onDuplicate: 'once'
        })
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

    function logFailure(job: JobRow, channel: string, failure: JobFailure, error: unknown) {
        log.warn(
            { jobId: job.id, channel, ...failure, thrown: errorFields(error) },
            'a release card could not be sent to a channel'
        )
    }

    /**
     * The job's outcome from every channel's (09 D-09.34): each failure is logged; one that may pass is
     * retried (channels already done skip on the retry); a channel another job holds is waited for without
     * using up an attempt; one that will not pass fails the job for good once the others are done. With a
     * channel held and one that will not pass, the held ones go to a job of their own: waiting uses up no
     * attempt, so a job that waited would ask the channel that refused again on every look. A card that went
     * out unrecorded is different: its lease is kept, so a job that waits does not send it again.
     */
    async function settle(job: JobRow, releaseId: string, outcomes: Outcome[]) {
        const failed = outcomes.filter(
            (outcome): outcome is Extract<Outcome, { error: unknown }> =>
                outcome.kind === 'failed' || outcome.kind === 'unrecorded'
        )
        const failures = failed.map((outcome) => ({ ...outcome, failure: failureOf(outcome.error) }))

        for (const { channel, failure, error } of failures) {
            logFailure(job, channel, failure, error)
        }

        const said = failures.map(({ channel, failure }) => `${channel}: ${failure.message}`).join('; ')

        const retryable = failures.filter(({ failure, repeatable }) => failure.retryable || repeatable)

        if (retryable.length > 0) {
            const first = retryable[0]?.error
            const retryAfterMs = Math.max(
                0,
                ...retryable.map(({ error }) =>
                    error instanceof ConnectorError ? (error.options.retryAfterMs ?? 0) : 0
                )
            )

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
        const again = new Date(clock.now().getTime() + CARD_BUSY_RETRY_MS)

        // Only a new card's job ends so, and it has one channel: nothing else of it is kept waiting.
        if (outcomes.some((outcome) => outcome.kind === 'moved')) {
            throw new DeferJob(again, 'The release changed while its card was being routed.')
        }

        if (busy.length > 0 && !failures.some((failure) => failure.kind === 'failed')) {
            throw new DeferJob(again, 'Another card job is posting this release’s card.')
        }

        if (failures.length > 0) {
            if (busy.length > 0) {
                await store.enqueue({
                    id: ids.next(),
                    orgId: job.orgId,
                    type: RELEASE_CARD_JOB,
                    payload: { releaseId, channels: busy },
                    runAt: again
                })
            }

            const unrecorded = failures.find((failure) => failure.kind === 'unrecorded')

            // The code and the cause are of one channel: a card out and unrecorded matters most.
            throw new PermanentJobError(
                unrecorded ? 'card_not_recorded' : 'card_not_sent',
                `The card could not be sent or recorded: ${said}`,
                (unrecorded ?? failures[0])?.error
            )
        }
    }

    async function deliver(job: JobRow, channel: Channel, context: Routed): Promise<Outcome> {
        const scope = { orgId: job.orgId as string }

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

        const card = options.notifierFor(connection, context.signal)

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

        // Per run: any later run of this job waits for the lease to lapse, so it never sends beside an earlier
        // one still running (its claim may have lapsed while it waits on the platform or the database), nor
        // again what an earlier one sent and could not record. The attempt number would not do: a job that
        // waits is given its attempt back.
        const holder = `${job.id}:${job.attempts}:${ids.next()}`
        const now = clock.now()
        const leased = await store.leaseCardMessage(scope, {
            id: ids.next(),
            projectId: context.project.id,
            channelId: channel.id,
            cardKey: releaseCardKey(context.releaseId),
            connectionId: connection.id,
            updateMode: 'in_place',
            releaseId: context.releaseId,
            holder,
            now,
            until: new Date(now.getTime() + CARD_LEASE_MS)
        })

        if (!leased) {
            return { kind: 'busy', channel: channel.id }
        }

        let sent: Awaited<ReturnType<typeof send>>

        try {
            sent = await send(scope, channel, connection, card, leased, holder, context)
        } catch (error) {
            await giveBack(scope, leased.id, holder)
            throw error
        }

        if (sent === 'busy') {
            return { kind: 'busy', channel: channel.id }
        }

        if (!sent || sent === 'moved') {
            await giveBack(scope, leased.id, holder)
            return sent ? { kind: 'moved', channel: channel.id } : { kind: 'skipped' }
        }

        try {
            await record(scope, channel.id, { ...sent.record, id: leased.id, holder })
        } catch (error) {
            // The lease is kept: it lapses on its own, after which a later event posts a new card.
            return { kind: 'unrecorded', channel: channel.id, error }
        }

        if (context.anew) {
            const unnoted = 'could not note that a card was recorded, so a retry of its job ends as a failure'
            await noteAfter(context.anew, { recorded: true }, unnoted)
        }

        return { kind: 'done' }
    }

    /**
     * Sends the card under the lease, and says what to record; undefined when there is nothing to send (the
     * event changed since it was routed, or this event is already there), `busy` when the lease was lost
     * before a post or an edit, `moved` when a new card's job has to route the release again.
     */
    async function send(
        scope: { orgId: string },
        channel: Channel,
        connection: ConnectionRow,
        card: CardNotifier,
        leased: CardMessageRow,
        holder: string,
        context: Routed
    ): Promise<
        | { ref: MessageRef | null; record: Omit<CardRecord, 'id' | 'holder' | 'now'> }
        | 'busy'
        | 'moved'
        | undefined
    > {
        // Read under the lease. A different event than the one routed is the next write's to send: that write
        // queued its own card job, which routes it to its own channels. No write posts a new card for a job
        // that asked for one, so that job routes it again.
        const { anew } = context
        const release = await store.getRelease(scope, context.releaseId)
        const event = release && releaseCardEvent(release.status)

        if (!release || event !== context.event) {
            if (anew && event) return 'moved'
            if (anew) log.warn({ jobId: anew.id, releaseId: context.releaseId }, NO_CARD)
            return undefined
        }

        const mode = (channel.mode ?? 'app') as ChannelMode
        const template = selectCardTemplate(context.config, event, channel, release.releaseTypeId)
        const updateMode = feasibleMode(template.updateMode, mode, card)
        const now = clock.now()
        const judged = { release, config: context.config, project: context.project, now }
        // A release that failed has nothing to run. A webhook cannot send a press back (08 §10.1).
        const buttons =
            options.runActions && event === 'release.ready' && mode !== 'webhook'
                ? releaseButtons({ ...judged, revision: context.revision })
                : undefined
        const input = releaseCardInput({
            ...judged,
            event,
            channel,
            revision: context.revision,
            baseUrl: options.baseUrl,
            recommendations: event === 'release.ready' ? releaseRecommendations(judged) : [],
            ...(buttons && { buttons })
        })
        if (release.url && !input.urls.releaseNotes) {
            log.warn(
                { project: context.project.slug, channel: channel.id, code: 'CARD-208' },
                'the release notes link was left off a card: it carries a user name, a password or a credential, or is no address; announce the release with a plain link'
            )
        }
        if (release.buildUrl && !input.urls.buildLog) {
            log.warn(
                { project: context.project.slug, channel: channel.id, code: 'CARD-208' },
                'the build link was left off a card: it carries a credential, or is no address; announce the release with a plain link'
            )
        }
        let document = renderCard(template, input)
        let message: RenderedMessage

        try {
            message = card.notifier.render(document, { mode })
        } catch (error) {
            // A connection set up to post only cannot take a press: its card still goes, without buttons. Any
            // other failure is left to the job, so that a passing one never costs a card its buttons.
            const refusedButtons = error instanceof ConnectorError && error.code === 'invalid_request'

            if (!buttons || !refusedButtons) throw error
            document = renderCard(template, { ...input, buttons: { auto: [] } })
            message = card.notifier.render(document, { mode })
            log.warn(
                { project: context.project.slug, channel: channel.id, ...logFields(error) },
                'a release card has no buttons: its connection cannot take a press'
            )
        }

        // What a post carries, and where. The build is its revision, as for "already there" below, and not
        // the row version, which a change that is not a new build moves too.
        const carried = [event, release.revision, connection.id, mode, channel.target].join(' ')
        // A new card may be out and unrecorded: the one in the row is then not the newest, and a post that
        // takes its place says so too, until a card is recorded.
        const newer = leased.lapsedSend?.startsWith(NEW) === true
        const posting = anew || newer ? `${NEW}${carried}` : carried

        // What was cut or left out, so a card that looks short says why (08 §12). Field by field: a warning's
        // `detail` is for the card builder, and is not logged.
        for (const warning of [...document.warnings, ...message.warnings]) {
            const { code, path } = warning
            log.warn(
                { project: context.project.slug, channel: channel.id, code, path, message: warning.message },
                'a release card was rendered with a warning'
            )
        }

        const target = { mode, address: channel.target }
        // Where the card is now, posted the same way: anything else (another connection, space, mode or update
        // mode) is a new card, not an edit of the old one.
        const sameHome =
            leased.connectionId === connection.id &&
            leased.target === channel.target &&
            leased.channelMode === mode &&
            leased.updateMode === updateMode
        // Its own thread per channel: two channels on one space do not reply in each other's thread.
        const threadKey = `grant-${channel.id}-${context.releaseId}`
        const record = (ref: MessageRef | null) => ({
            ref,
            record: {
                connectionId: connection.id,
                updateMode,
                target: channel.target,
                channelMode: mode,
                platformRef: ref === null ? null : { ...ref },
                threadKey: updateMode === 'thread' ? threadKey : null,
                lastEvent: event,
                releaseVersion: release.rowVersion,
                releaseRevision: release.revision,
                configRevisionId: context.revisionId
            }
        })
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

        if (anew) {
            return post()
        }

        if (!sameHome || leased.platformRef === null || newer) {
            // This event of this build may already be there from a post that did not say where (a rebuild is
            // news: in a thread or as a new card, it goes out).
            if (sameHome && leased.lastEvent === event && leased.releaseRevision === release.revision) {
                return undefined
            }

            return post()
        }

        // Already showing this event of this release, as this configuration renders it: a retry or a deferral
        // of this job, not a change.
        if (
            leased.lastEvent === event &&
            leased.releaseVersion === release.rowVersion &&
            leased.configRevisionId === context.revisionId
        ) {
            return undefined
        }

        if (updateMode === 'in_place' && card.notifier.update) {
            if (!(await keepLease(null))) {
                return 'busy'
            }

            try {
                await card.notifier.update(leased.platformRef, message)
                return record(leased.platformRef)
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

        // A thread gets the next event as a reply, and so does a rebuild (a new revision) of the same event; `new`
        // posts them again. The same event of the same build is already there.
        return leased.lastEvent === event && leased.releaseRevision === release.revision ? undefined : post()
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
}
