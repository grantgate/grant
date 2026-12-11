// SPDX-License-Identifier: Apache-2.0
// The `notify.card` job for releases (09 §7.1, 08): renders a release's card for each channel its event is
// routed to, and posts it there, or updates the card already there (D-09.34).
//
// A card is leased before the release is read for it, so one job at a time posts or updates it, and a job
// whose event changed meanwhile leaves the card to the job the change queued. A post that may have reached
// the platform without saying where is recorded by its event, so no retry posts that event twice.

import { renderCard } from '@grantgate/card-model'
import type { CardEvent, Channel, ChannelMode, ProjectConfig } from '@grantgate/config-model'
import { parseConfig } from '@grantgate/config-model'
import {
    ConnectorError,
    type MessageRef,
    type Notifier,
    type NotifierManifest
} from '@grantgate/connector-sdk'
import {
    type Clock,
    type IdGenerator,
    projectNamespace,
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
    JobRow,
    ReleaseStore
} from '@grantgate/db'
import { DeferJob, failureOf, type JobHandler, PermanentJobError } from './jobs.ts'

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
const RECORD_ATTEMPTS = 3

export interface CardNotifier {
    notifier: Notifier
    manifest: NotifierManifest
}

export interface ReleaseCardOptions {
    store: Pick<ReleaseStore, 'getRelease'> &
        Pick<ConfigStore, 'getProject' | 'getPublished'> &
        Pick<ConnectionStore, 'getConnection'> &
        Omit<CardMessageStore, 'listCardMessages'>
    /** The connection's notifier, bound to it (11 §9); undefined when its connector posts no cards. */
    notifierFor: (connection: ConnectionRow, signal: AbortSignal) => CardNotifier | undefined
    /** GRANT_BASE_URL. */
    baseUrl: string
    clock: Clock
    ids: IdGenerator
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

/** The platform may have the message though the call failed: a timeout, a 5xx, or an answer without its name. */
export const mayHaveArrived = (error: unknown) =>
    error instanceof ConnectorError &&
    (error.options.sentToProvider === 'unknown' ||
        (error.options.sentToProvider === 'yes' && error.code === 'unknown'))

/** The message is gone, or Grant may no longer edit it: post the card again (the connector's hint says so). */
const cannotUpdate = (error: unknown) =>
    error instanceof ConnectorError && (error.code === 'not_found' || error.code === 'permission_denied')

type Outcome = { kind: 'done' | 'skipped' | 'busy' } | { kind: 'failed'; channel: string; error: unknown }

interface Routed {
    releaseId: string
    event: CardEvent
    project: { id: string; slug: string; name: string }
    config: ProjectConfig
    revision: number
    revisionId: string
    signal: AbortSignal
}

export function releaseCardHandler(options: ReleaseCardOptions): JobHandler {
    const { store, clock, ids, log } = options

    return async (job, { signal }) => {
        const releaseId = (job.payload as { releaseId?: unknown } | null)?.releaseId

        if (typeof releaseId !== 'string' || !job.orgId) {
            throw new PermanentJobError('invalid_payload', 'A notify.card job names no release.')
        }

        if (clock.now().getTime() - job.runAt.getTime() > CARD_STALE_MS) {
            log.warn(
                { jobId: job.id, releaseId, queuedAt: job.runAt },
                'skipped a release card job queued over a day ago; the card would be old news'
            )
            return
        }

        const scope = { orgId: job.orgId }
        const release = await store.getRelease(scope, releaseId)
        const event = release && releaseCardEvent(release.status)

        if (!release || !event) {
            return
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
                { project: project.slug, route: failed.routeId, reason: failed.message },
                'a route of a release card could not be evaluated and was left out'
            )
        }

        const context: Routed = {
            releaseId,
            event,
            project,
            config,
            revision: published.number,
            revisionId: published.id,
            signal
        }
        const outcomes: Outcome[] = []

        for (const channel of routed.channels) {
            try {
                outcomes.push(await deliver(job, channel, context))
            } catch (error) {
                outcomes.push({ kind: 'failed', channel: channel.id, error })
            }
        }

        settle(job, outcomes)
    }

    /**
     * The job's outcome from every channel's (09 D-09.34): each failure is logged; one that may pass is
     * retried (channels already done skip on the retry); a channel another job holds is waited for without
     * using up an attempt; one that will not pass fails the job for good once the others are done.
     */
    function settle(job: JobRow, outcomes: Outcome[]) {
        const failed = outcomes.filter((outcome) => outcome.kind === 'failed')
        const failures = failed.map((outcome) => ({ ...outcome, failure: failureOf(outcome.error) }))

        for (const { channel, failure } of failures) {
            log.warn({ jobId: job.id, channel, ...failure }, 'a release card could not be sent to a channel')
        }

        const said = failures.map(({ channel, failure }) => `${channel}: ${failure.message}`).join('; ')
        const retryable = failures.filter(({ failure }) => failure.retryable)

        if (retryable.length > 0) {
            const first = retryable[0]?.error
            const retryAfterMs = Math.max(
                0,
                ...retryable.map(({ error }) =>
                    error instanceof ConnectorError ? (error.options.retryAfterMs ?? 0) : 0
                )
            )

            // Nothing of these reached a platform (failureOf keeps no retry for one that may have).
            throw new ConnectorError(
                first instanceof ConnectorError ? first.code : 'unknown',
                `The card could not be sent to ${retryable.length} channel(s) yet: ${said}`,
                { retryable: true, sentToProvider: 'no', ...(retryAfterMs > 0 && { retryAfterMs }) }
            )
        }

        if (outcomes.some((outcome) => outcome.kind === 'busy')) {
            throw new DeferJob(
                new Date(clock.now().getTime() + CARD_BUSY_RETRY_MS),
                'Another card job is posting this release’s card.'
            )
        }

        if (failures.length > 0) {
            throw new PermanentJobError('card_not_sent', `The card could not be sent: ${said}`)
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

        const holder = job.id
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
            return { kind: 'busy' }
        }

        let sent: { ref: MessageRef | null; record: Omit<CardRecord, 'id' | 'holder' | 'now'> } | undefined

        try {
            sent = await send(scope, channel, connection, card, leased, context)
        } catch (error) {
            await giveBack(scope, leased.id, holder)
            throw error
        }

        if (!sent) {
            await giveBack(scope, leased.id, holder)
            return { kind: 'skipped' }
        }

        await record(scope, { ...sent.record, id: leased.id, holder })
        return { kind: 'done' }
    }

    /**
     * Sends the card under the lease, and says what to record; undefined when there is nothing to send (the
     * event changed since it was routed, or this event is already there).
     */
    async function send(
        scope: { orgId: string },
        channel: Channel,
        connection: ConnectionRow,
        card: CardNotifier,
        leased: CardMessageRow,
        context: Routed
    ) {
        // Read under the lease. A different event than the one routed is the next write's to send: that write
        // queued its own card job, which routes it to its own channels.
        const release = await store.getRelease(scope, context.releaseId)
        const event = release && releaseCardEvent(release.status)

        if (!release || event !== context.event) {
            return undefined
        }

        const mode: ChannelMode = channel.mode ?? 'app'
        const template = selectCardTemplate(context.config, event, channel, release.releaseTypeId)
        const updateMode = feasibleMode(template.updateMode, mode, card)
        const message = card.notifier.render(
            renderCard(
                template,
                releaseCardInput({
                    release,
                    config: context.config,
                    project: context.project,
                    event,
                    channel,
                    revision: context.revision,
                    baseUrl: options.baseUrl
                })
            ),
            { mode }
        )
        const target = { mode, address: channel.target }
        // Where the card is now, posted the same way: anything else (another connection, space, mode or update
        // mode) is a new card, not an edit of the old one.
        const sameHome =
            leased.connectionId === connection.id &&
            leased.target === channel.target &&
            leased.channelMode === mode &&
            leased.updateMode === updateMode
        const threadKey = `grant-${context.releaseId}`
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
                configRevisionId: context.revisionId
            }
        })
        const post = async () => {
            try {
                return record(
                    await card.notifier.post(target, message, updateMode === 'thread' ? { threadKey } : {})
                )
            } catch (error) {
                if (!mayHaveArrived(error)) {
                    throw error
                }

                // It may be there: record the event without a reference, so no retry posts it again.
                log.warn(
                    { channel: channel.id, code: (error as ConnectorError).code },
                    'a release card may have been posted without the platform saying where; it is not posted again'
                )
                return record(null)
            }
        }

        if (!sameHome || leased.platformRef === null) {
            // This event may already be there from a post that did not say where.
            if (sameHome && leased.lastEvent === event) {
                return undefined
            }

            return post()
        }

        if (updateMode === 'in_place' && card.notifier.update) {
            try {
                await card.notifier.update(leased.platformRef, message)
                return record(leased.platformRef)
            } catch (error) {
                if (!cannotUpdate(error)) {
                    throw error
                }

                return post()
            }
        }

        // A thread gets the next event as a reply; `new` posts it again. The same event again is already there.
        return leased.lastEvent === event ? undefined : post()
    }

    /** Records what was sent, trying the write again: the post must not be repeated. */
    async function record(scope: { orgId: string }, entry: CardRecord | Omit<CardRecord, 'now'>) {
        for (let attempt = 1; ; attempt += 1) {
            try {
                if (!(await store.recordCardMessage(scope, { ...entry, now: clock.now() }))) {
                    log.warn(
                        { cardId: entry.id, channel: entry.target },
                        'a release card was sent after its lease lapsed; another card job may send it again'
                    )
                }
                return
            } catch (error) {
                if (attempt >= RECORD_ATTEMPTS) {
                    // Not a retry: the card went out, and a retry would post it again.
                    throw new PermanentJobError(
                        'card_not_recorded',
                        `The card was sent but could not be recorded (${error instanceof Error ? error.message : String(error)}); the next event posts a new card.`
                    )
                }
            }
        }
    }

    async function giveBack(scope: { orgId: string }, id: string, holder: string) {
        try {
            await store.releaseCardMessage(scope, id, holder)
        } catch (error) {
            log.warn({ cardId: id, err: error }, 'could not give a card back; its lease lapses on its own')
        }
    }
}
