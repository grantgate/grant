// SPDX-License-Identifier: Apache-2.0
// The `notify.run_card` job (09 §7.1, 08 §6–§7): shows a run as it stands on the cards it belongs on
// (`runCardPlacements`), in the channels its event is routed to. How a card is sent is every card job's
// (card-delivery.ts).
//
// A run that waits for approval has a card of its own, edited where the channel can. What became of a run is
// on its release's card, which shows the newest news of the release and of its runs; where the release's own
// card is not one to edit, on a card of the run's. Where a card cannot be edited, each event of a run is
// posted once, and each result it finishes with.
//
// The run is read again under each card's lease. One that has moved on since it was routed is left to the job
// its change queues, so older news never takes the place of newer.
//
// A run changes far more often than what its card says, so a card that says it already is left alone. That is
// judged only while the last send of the card is accounted for: an extra edit that changes nothing is
// harmless, a card left wrong is not.

import { createHash } from 'node:crypto'
import { type CardDocument, howToApprove, renderCard } from '@grantgate/card-model'
import type { Channel, ChannelMode } from '@grantgate/config-model'
import type { MessageRef } from '@grantgate/connector-sdk'
import {
    channelCardJobKey,
    type IdGenerator,
    newCardJobKey,
    RUN_CARD_JOB,
    type RunCardPlacement,
    releaseCardEvent,
    releaseCardKey,
    routeRunEvent,
    runCardInput,
    runCardKey,
    runCardPlacements,
    selectCardTemplate
} from '@grantgate/core'
import type {
    CardMessageRow,
    CardMessageStore,
    CardUpdateMode,
    ConnectionRow,
    ConnectionStore,
    JobRow,
    ReleaseStore,
    RunStore
} from '@grantgate/db'
import {
    CARD_BUSY_RETRY_MS,
    CARD_LEASE_MS,
    CARD_STALE_MS,
    type CardDeliveryOptions,
    type CardNotifier,
    cardDelivery,
    editing,
    feasibleMode,
    NEW,
    type Outcome,
    type Sent
} from './card-delivery.ts'
import { DeferJob, type JobHandler, PermanentJobError } from './jobs.ts'
import {
    type RunCardRead,
    type RunCardStore,
    readRunCard,
    runNewsAt,
    UnreadableConfig
} from './run-card-facts.ts'

/** Behind every other job, so that a release's card never waits on the cards of runs. */
export const RUN_CARD_PRIORITY = -1

export interface RunCardOptions extends Pick<CardDeliveryOptions, 'notifierFor' | 'clock' | 'wait' | 'pace'> {
    log: CardDeliveryOptions['log'] & Parameters<typeof readRunCard>[1]
    store: RunCardStore &
        Pick<ConnectionStore, 'getConnection'> &
        Pick<RunStore, 'enqueue' | 'amendJob' | 'hasOpenJob'> &
        Pick<ReleaseStore, 'getReleaseNewsAt'> &
        CardMessageStore
    ids: IdGenerator
    /** GRANT_BASE_URL. */
    baseUrl: string
}

/** One channel a placement of the run goes to. */
interface Target {
    placement: RunCardPlacement
    channel: Channel
    /** Whether a card may be posted there. False: the one that is there is only kept up to date. */
    posts: boolean
}

/** A card under its lease, and how it goes to its channel. */
interface Leased {
    card: CardNotifier
    connection: ConnectionRow
    updateMode: CardUpdateMode
    leased: CardMessageRow
    holder: string
}

/**
 * What a card says to a channel: what would be sent, through what and to where. The configuration's revision
 * number is left out, so that a publish which changes nothing else sends nothing.
 */
function hashOf(
    card: CardNotifier,
    document: CardDocument,
    home: { connection: ConnectionRow; mode: ChannelMode; target: string }
) {
    const unnumbered = JSON.parse(JSON.stringify(document), (key, value) =>
        key === 'rev' ? 0 : (value as unknown)
    ) as CardDocument
    const message = card.notifier.render(unnumbered, { mode: home.mode })
    const { id, rowVersion } = home.connection

    return createHash('sha256')
        .update(JSON.stringify([id, rowVersion, home.mode, home.target, message]))
        .digest('hex')
}

/** What a run's card was last sent for: a late result of a finished run is news of its own. */
const newsOf = ({ event, status }: RunCardPlacement) =>
    event === 'run.finished' ? `${event}/${status}` : event

/** The run's own card of its release, where the release's card is not the one to edit. */
const ownKey = (releaseId: string, runId: string) => `${releaseCardKey(releaseId)}/run:${runId}`

/** The card a placement of the run goes to in a channel. */
function keyOf(
    { config, release, run }: RunCardRead['facts'],
    placement: RunCardPlacement,
    channel: Channel,
    card: CardNotifier,
    updateMode: CardUpdateMode
) {
    if (placement.card === 'approval') return runCardKey(run.id)
    // A card that cannot be edited is one post for each thing that happens to a run.
    if (updateMode !== 'in_place') return `${ownKey(release.id, run.id)}/${newsOf(placement)}`

    // The release's card is taken over only where the release's own news edits it: else the two would share
    // a row, and each post its card again over the other's.
    const event = releaseCardEvent(release.status) ?? 'release.ready'
    const releases = selectCardTemplate(config, event, channel, release.releaseTypeId)
    const mode = (channel.mode ?? 'app') as ChannelMode

    return feasibleMode(releases.updateMode, mode, card) === 'in_place'
        ? releaseCardKey(release.id)
        : ownKey(release.id, run.id)
}

const samePlacement = (one: RunCardPlacement) => (other: RunCardPlacement) =>
    one.card === other.card && one.event === other.event && one.status === other.status

export function runCardHandler(options: RunCardOptions): JobHandler {
    const { store, clock, ids, log, baseUrl } = options
    const { channelCard, cardSender, underLease, attempt, finish } = cardDelivery({
        ...options,
        noun: 'run card'
    })

    /** The run as it stands; undefined when there is nothing to show of it. */
    async function read(orgId: string, runId: string, draw = false) {
        try {
            return await readRunCard(store, log, orgId, runId, { draw })
        } catch (error) {
            if (error instanceof UnreadableConfig) {
                throw new PermanentJobError('invalid_config', error.message)
            }
            throw error
        }
    }

    /** The channels a placement goes to. */
    async function targetsOf(
        orgId: string,
        { facts }: RunCardRead,
        placement: RunCardPlacement
    ): Promise<Target[]> {
        const { config, project, run } = facts
        let routed: Channel[] = []

        if (placement.posts) {
            const judged = routeRunEvent({ ...facts, placement, now: clock.now(), baseUrl })

            for (const failed of judged.failed) {
                log.warn(
                    // The code or class only: the engine's message can quote the values the condition read.
                    {
                        project: project.slug,
                        route: failed.routeId,
                        code: failed.code,
                        errorName: failed.errorName
                    },
                    'a route of a run card could not be evaluated and was left out; check its condition'
                )
            }
            routed = judged.channels
        }

        // A card that shows the run is brought up to date wherever it is, routed there still or not: a
        // channel told that a run started is told how it ended.
        const onRelease = placement.card === 'release'
        const keys = onRelease
            ? [releaseCardKey(facts.release.id), ownKey(facts.release.id, run.id)]
            : [runCardKey(run.id)]
        const rows = await Promise.all(keys.map((key) => store.listCardMessages({ orgId }, project.id, key)))
        const shown = rows.flat().filter((row) => !onRelease || row.runId === run.id)
        const there = new Set(shown.map(({ channelId }) => channelId))
        const posts = new Set(routed.map(({ id }) => id))

        return config.channels
            .filter(({ id }) => there.has(id) || posts.has(id))
            .map((channel) => ({ placement, channel, posts: posts.has(channel.id) }))
    }

    /** Whether the release's card shows news that came after this run's, which then stays. */
    async function outdated(
        orgId: string,
        leased: CardMessageRow,
        runId: string,
        release: RunCardRead['facts']['release'],
        newsAt: Date
    ) {
        if (leased.runId === runId || leased.lastEvent === null) return false

        if (leased.runId !== null) {
            const other = await store.viewRun({ orgId }, { id: leased.runId })

            return other !== undefined && runNewsAt(other, null) > newsAt
        }

        if (!releaseCardEvent(release.status)) return false
        const at = await store.getReleaseNewsAt({ orgId }, release.id)

        return at !== undefined && at > newsAt
    }

    /** Whether a new card of the release is on its way: to this channel, or to channels not yet known. */
    async function newCardAsked(orgId: string, releaseId: string, channelId: string) {
        return (
            (await store.hasOpenJob({ orgId }, newCardJobKey(releaseId))) ||
            (await store.hasOpenJob({ orgId }, channelCardJobKey(releaseId, channelId)))
        )
    }

    async function deliver(
        job: JobRow,
        target: Target,
        found: RunCardRead,
        signal: AbortSignal
    ): Promise<Outcome> {
        const scope = { orgId: job.orgId as string }
        const { placement, channel } = target
        const { run, release, project, config } = found.facts

        // A new card of the release on its way to this channel: sent before it, this news would be lost.
        if (placement.card === 'release' && (await newCardAsked(scope.orgId, release.id, channel.id))) {
            return { kind: 'busy', channel: channel.id }
        }

        const { connection, card } = await channelCard(scope, channel, signal)
        const template = selectCardTemplate(config, placement.event, channel, release.releaseTypeId)
        const mode = (channel.mode ?? 'app') as ChannelMode
        const updateMode = feasibleMode(template.updateMode, mode, card)
        const cardKey = keyOf(found.facts, placement, channel, card, updateMode)
        const holder = `${job.id}:${job.attempts}:${ids.next()}`
        const now = clock.now()
        const leased = await store.leaseCardMessage(scope, {
            id: ids.next(),
            projectId: project.id,
            channelId: channel.id,
            cardKey,
            connectionId: connection.id,
            updateMode: 'in_place',
            releaseId: release.id,
            holder,
            now,
            until: new Date(now.getTime() + CARD_LEASE_MS)
        })

        if (!leased) {
            return { kind: 'busy', channel: channel.id }
        }

        return underLease(scope, channel.id, leased, holder, undefined, () =>
            send(scope.orgId, run.id, target, { card, connection, updateMode, leased, holder })
        )
    }

    /**
     * Sends the card under the lease, and says what to record; undefined when there is nothing to send (the
     * run has moved on, or the card says it already), `busy` when the lease was lost, `moved` when the job
     * has to look again at where the card goes.
     */
    async function send(
        orgId: string,
        runId: string,
        { placement, channel, posts }: Target,
        { card, connection, updateMode, leased, holder }: Leased
    ): Promise<Sent | 'busy' | 'moved' | undefined> {
        const found = await read(orgId, runId, true)
        const still = found && runCardPlacements(found.facts.run).find(samePlacement(placement))

        // Gone, or moved on: the change that moved it queues its own job.
        if (!found || !still) return undefined

        const { facts, published, newsAt } = found
        const { run, release, project, config } = facts
        const { event } = placement
        const news = newsOf(placement)
        const mode = (channel.mode ?? 'app') as ChannelMode
        const sameHome =
            leased.connectionId === connection.id &&
            leased.target === channel.target &&
            leased.channelMode === mode &&
            leased.updateMode === updateMode

        if (keyOf(facts, placement, channel, card, updateMode) !== leased.cardKey) return 'moved'
        if (updateMode !== 'in_place' && (!posts || (sameHome && leased.lastEvent === news))) {
            return undefined
        }

        if (
            placement.card === 'release' &&
            updateMode === 'in_place' &&
            sameHome &&
            (await outdated(orgId, leased, runId, release, newsAt))
        ) {
            return undefined
        }

        // Asked again right before it goes: a new card of the release queued meanwhile would take its place.
        if (placement.card === 'release' && (await newCardAsked(orgId, release.id, channel.id))) {
            return 'moved'
        }

        const chosen = selectCardTemplate(config, event, channel, release.releaseTypeId)
        // How to approve the run is said only while it can be.
        const how = howToApprove(channel.locale)
        const template =
            placement.status === 'awaiting_approval'
                ? chosen
                : {
                      ...chosen,
                      blocks: chosen.blocks.filter((block) => block.type !== 'context' || block.text !== how)
                  }
        const { input, warnings } = runCardInput({
            ...facts,
            placement,
            now: clock.now(),
            baseUrl,
            channel,
            revision: published.number
        })
        const document = renderCard(template, input)
        const message = card.notifier.render(document, { mode })
        const hash = hashOf(card, document, { connection, mode, target: channel.target })

        for (const { code, path, message: said } of [
            ...warnings,
            ...document.warnings,
            ...message.warnings
        ]) {
            log.warn(
                { project: project.slug, channel: channel.id, code, path, message: said },
                'a run card was rendered with a warning'
            )
        }

        const threadKey = `grant-${channel.id}-${release.id}`
        const carried = [news, run.id, connection.id, mode, channel.target].join(' ')
        // A new card of the release may be out and unrecorded: the one in the row is then not the newest.
        const newer = leased.lapsedSend?.startsWith(NEW) === true
        const record = (ref: MessageRef | null): Sent => ({
            ref,
            record: {
                renderHash: ref === null ? null : hash,
                runId: run.id,
                connectionId: connection.id,
                updateMode,
                target: channel.target,
                channelMode: mode,
                platformRef: ref === null ? null : { ...ref },
                threadKey: updateMode === 'thread' ? threadKey : null,
                lastEvent: news,
                releaseVersion: release.rowVersion,
                releaseRevision: release.revision,
                configRevisionId: published.id
            }
        })
        const { post, edit } = cardSender({
            scope: { orgId },
            channel,
            card,
            leased,
            holder,
            anew: undefined,
            event,
            carried,
            posting: newer ? `${NEW}${carried}` : carried,
            target: { mode, address: channel.target },
            message,
            updateMode,
            threadKey,
            record,
            reposts: posts
        })

        if (updateMode !== 'in_place') return post()

        if (!sameHome || leased.platformRef === null || newer) {
            // This news of this run may be there from a post that did not say where.
            if (sameHome && leased.runId === run.id && leased.lastEvent === news) return undefined
            return posts ? post() : undefined
        }

        // The card says this already: nothing of it is out unrecorded, and it is of the same run and build.
        if (
            leased.lapsedSend === null &&
            leased.runId === run.id &&
            leased.lastEvent === news &&
            leased.releaseRevision === release.revision &&
            leased.renderHash === hash
        ) {
            return undefined
        }

        return editing(card.notifier) ? edit(card.notifier, leased.platformRef) : undefined
    }

    return async (job, { signal }) => {
        const payload = (job.payload ?? {}) as { runId?: unknown; channels?: unknown }
        const { runId, channels: only } = payload

        if (typeof runId !== 'string' || !job.orgId) {
            throw new PermanentJobError('invalid_payload', 'A notify.run_card job names no run.')
        }

        if (only !== undefined && !(Array.isArray(only) && only.every((id) => typeof id === 'string'))) {
            throw new PermanentJobError(
                'invalid_payload',
                'A notify.run_card job names its channels wrongly.'
            )
        }

        if (clock.now().getTime() - job.createdAt.getTime() > CARD_STALE_MS) {
            log.warn(
                { jobId: job.id, runId, queuedAt: job.createdAt },
                'skipped a run card job queued over a day ago; the card would be old news'
            )
            return
        }

        const found = await read(job.orgId, runId)
        if (!found) return

        const placements = runCardPlacements(found.facts.run)

        // A new card of the release on its way takes this news: sent before it, the news would be lost.
        if (
            placements.some(({ card }) => card === 'release') &&
            (await store.hasOpenJob({ orgId: job.orgId }, newCardJobKey(found.facts.release.id)))
        ) {
            const again = new Date(clock.now().getTime() + CARD_BUSY_RETRY_MS)

            throw new DeferJob(again, 'A new card for this run’s release is being posted.')
        }

        const targets: Target[] = []

        for (const placement of placements) {
            targets.push(...(await targetsOf(job.orgId, found, placement)))
        }

        const outcomes: Outcome[] = []

        for (const target of targets) {
            const { channel } = target

            if (only && !only.includes(channel.id)) continue

            outcomes.push(await attempt(channel.id, () => deliver(job, target, found, signal)))
        }

        await finish(job, signal, outcomes, {
            type: RUN_CARD_JOB,
            payload: (channels) => ({ runId, channels }),
            busy: 'Another card job is posting this run’s card.',
            moved: 'This run’s release or its cards changed while the card was being sent.',
            priority: RUN_CARD_PRIORITY
        })
    }
}
