// SPDX-License-Identifier: Apache-2.0
// The `notify.card` job for releases (09 §7.1, 08): renders a release's card for each channel its event is
// routed to, and posts it there, or updates the card already there. A card is leased before the release is
// read for it, so one job at a time posts or updates it and the last job shows the newest state.

import { renderCard } from '@grantgate/card-model'
import { type CardEvent, type Channel, parseConfig } from '@grantgate/config-model'
import type { Notifier, NotifierManifest } from '@grantgate/connector-sdk'
import { ConnectorError } from '@grantgate/connector-sdk'
import {
    type Clock,
    type IdGenerator,
    projectNamespace,
    releaseCardEvent,
    releaseCardInput,
    releaseCardKey,
    releaseNamespace,
    routeEvent,
    selectCardTemplate
} from '@grantgate/core'
import type {
    CardMessageStore,
    CardUpdateMode,
    ConfigStore,
    ConnectionRow,
    ConnectionStore,
    JobRow,
    ReleaseStore
} from '@grantgate/db'
import { type JobHandler, PermanentJobError } from './jobs.ts'

/** How long a card job holds a card: longer than a job's time (JOB_TIMEOUT_MS), so it never lapses mid-post. */
export const CARD_LEASE_MS = 90_000

export interface CardNotifier {
    notifier: Notifier
    manifest: NotifierManifest
}

export interface ReleaseCardOptions {
    store: Pick<ReleaseStore, 'getRelease'> &
        Pick<ConfigStore, 'getProject' | 'getPublished'> &
        Pick<ConnectionStore, 'getConnection'> &
        CardMessageStore
    /** The connection's notifier, bound to it (11 §9); undefined when its connector posts no cards. */
    notifierFor: (connection: ConnectionRow, signal: AbortSignal) => CardNotifier | undefined
    /** GRANT_BASE_URL. */
    baseUrl: string
    clock: Clock
    ids: IdGenerator
    log: { warn(fields: object, message: string): void }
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

/** Another card job holds this card: try again shortly, when it has posted. */
const busy = (channel: string) =>
    new ConnectorError('conflict', `Another card job is posting the card in channel ${channel}.`, {
        retryable: true,
        sentToProvider: 'no'
    })

export function releaseCardHandler(options: ReleaseCardOptions): JobHandler {
    const { store, clock, ids, log } = options

    return async (job, { signal }) => {
        const releaseId = (job.payload as { releaseId?: unknown } | null)?.releaseId

        if (typeof releaseId !== 'string' || !job.orgId) {
            throw new PermanentJobError('invalid_payload', 'A notify.card job names no release.')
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
            event: { type: event, status: release.status, release: releaseNamespace(release, config) },
            project: projectNamespace(project, config),
            now: clock.now()
        })

        for (const failed of routed.failed) {
            log.warn(
                { project: project.slug, route: failed.routeId, reason: failed.message },
                'a route of a release card could not be evaluated and was left out'
            )
        }

        const problems: unknown[] = []

        for (const channel of routed.channels) {
            try {
                await deliver(job, channel, {
                    releaseId,
                    project,
                    config,
                    revision: published.number,
                    revisionId: published.id,
                    signal
                })
            } catch (error) {
                problems.push(error)
            }
        }

        // Each channel was tried; a retry posts again only where it did not get through (08 §11).
        if (problems.length > 0) {
            throw (
                problems.find((error) => error instanceof ConnectorError && error.options.retryable) ??
                problems[0]
            )
        }
    }

    async function deliver(
        job: JobRow,
        channel: Channel,
        context: {
            releaseId: string
            project: { id: string; slug: string; name: string }
            config: NonNullable<ReturnType<typeof parseConfig>['config']>
            revision: number
            revisionId: string
            signal: AbortSignal
        }
    ) {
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

        const mode = channel.mode ?? 'app'
        const holder = `${job.id}:${job.attempts}`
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
            throw busy(channel.id)
        }

        try {
            // Read under the lease: a newer state than this job was queued for is what the card shows.
            const release = await store.getRelease(scope, context.releaseId)
            const event: CardEvent | undefined = release && releaseCardEvent(release.status)

            if (!release || !event) {
                await store.releaseCardMessage(scope, leased.id, holder)
                return
            }

            const template = selectCardTemplate(context.config, event, channel, release.releaseTypeId)
            const updateMode = feasibleMode(template.updateMode, mode, card)
            const rendered = renderCard(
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
            )
            const message = card.notifier.render(rendered, { mode })
            const target = { mode, address: channel.target }
            // A card posted through another connection (the channel's was changed) is not this one's to edit.
            const posted =
                leased.platformRef !== null && leased.connectionId === connection.id
                    ? leased.platformRef
                    : null
            const threadKey = leased.threadKey ?? `grant-${context.releaseId}`
            let platformRef = posted

            if (!posted) {
                platformRef = await card.notifier.post(
                    target,
                    message,
                    updateMode === 'thread' ? { threadKey } : {}
                )
            } else if (updateMode === 'in_place' && card.notifier.update) {
                await card.notifier.update(posted, message)
            } else if (leased.lastEvent !== event) {
                // A thread gets the next event as a reply; `new` posts it again. The same event again is
                // already there.
                await card.notifier.post(target, message, updateMode === 'thread' ? { threadKey } : {})
            }

            await store.recordCardMessage(scope, {
                id: leased.id,
                holder,
                connectionId: connection.id,
                updateMode,
                platformRef: platformRef as Record<string, string>,
                threadKey: updateMode === 'thread' ? threadKey : null,
                lastEvent: event,
                configRevisionId: context.revisionId,
                now: clock.now()
            })
        } catch (error) {
            await store.releaseCardMessage(scope, leased.id, holder)
            throw error
        }
    }
}
