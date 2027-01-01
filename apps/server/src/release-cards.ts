// SPDX-License-Identifier: Apache-2.0
// The `notify.card` job for releases (09 §7.1, 08): renders a release's card for each channel its event is
// routed to, and posts it there, or updates the card already there (D-09.34).
//
// A card is leased before the release is read for it, so one job at a time posts or updates it, and a job
// whose event changed meanwhile leaves the card to the job the change queued. How it is then sent is every
// card job's (card-delivery.ts).
//
// A card that shows newer news of a run of the present build than the release has keeps it, drawn again
// (`keepRunNews`). News of an earlier build's run does not: the card is about the build there is now.
//
// A job's payload may name `channels`: it then sends to those of the routed channels only (see `finish` in
// card-delivery.ts).
//
// A job with `newCard` asks for the card to be posted again though one is there. It posts nothing itself: it
// queues one job that holds the channels routed then (`holdChannels`), which queues one job for each
// (`fanOut`). So the channels are those of its first run. A channel's job notes on itself that it is about to
// post, and then what it learnt: run again, it posts only if nothing of its own can be out. One card too few,
// said as a failure, rather than two. A job that asks for no new card waits while one for its release is
// still on the way to the channel (`channelCardJobKey`; `newCardJobKey` while the channels are not yet known).

import { renderCard } from '@grantgate/card-model'
import {
    type CardEvent,
    type Channel,
    type ChannelMode,
    type ProjectConfig,
    parseConfig
} from '@grantgate/config-model'
import { ConnectorError, type MessageRef, type RenderedMessage } from '@grantgate/connector-sdk'
import {
    builtAgain,
    type Clock,
    channelCardJobKey,
    type IdGenerator,
    newCardJobKey,
    newWorkBudget,
    projectNamespace,
    RELEASE_CARD_JOB,
    releaseCardEvent,
    releaseCardInput,
    releaseCardKey,
    releaseEventNamespace,
    routeEvent,
    runCardPlacements,
    selectCardTemplate
} from '@grantgate/core'
import type {
    CardMessageRow,
    CardMessageStore,
    CardUpdateMode,
    ConfigStore,
    ConnectionRow,
    ConnectionStore,
    JobRow,
    ProjectRow,
    ReleaseStore,
    RunStore
} from '@grantgate/db'
import {
    CARD_BUSY_RETRY_MS,
    CARD_LEASE_MS,
    CARD_STALE_MS,
    type CardDeliveryOptions,
    type CardNotifier,
    type ChannelPace,
    cardDelivery,
    derivedJobId,
    editing,
    feasibleMode,
    NEW,
    type Outcome,
    type Sent
} from './card-delivery.ts'
import { type CardJudgement, cardJudgement } from './card-judgement.ts'
import { logFields } from './error-text.ts'
import { DeferJob, type JobHandler, PermanentJobError } from './jobs.ts'
import { releaseRecommendations } from './release-recommendations.ts'
import { type RunCardStore, readRunCard, runNewsAt } from './run-card-facts.ts'
import { CARD_SPENT, drawRunCard, routeLeftOut } from './run-cards.ts'

export { type CardNotifier, feasibleMode, mayHaveArrived } from './card-delivery.ts'

export interface ReleaseCardOptions {
    store: Pick<ReleaseStore, 'getRelease' | 'getReleaseNewsAt'> &
        Pick<ConfigStore, 'getProject' | 'getPublished'> &
        Pick<ConnectionStore, 'getConnection'> &
        Pick<RunStore, 'enqueue' | 'amendJob' | 'hasOpenJob'> &
        Omit<CardMessageStore, 'listCardMessages'> &
        RunCardStore
    /** The connection's notifier, bound to it (11 §9); undefined when its connector posts no cards. */
    notifierFor: CardDeliveryOptions['notifierFor']
    /** GRANT_BASE_URL. */
    baseUrl: string
    /** Set only where a run that is started is also sent: without it no card has a button to press. */
    runActions?: boolean
    clock: Clock
    ids: IdGenerator
    /** Waits between two tries to write what was sent. A timer unless given. */
    wait?: (ms: number) => Promise<void>
    /** The channels that asked to slow down, shared with the other card jobs. */
    pace?: ChannelPace
    log: {
        warn(fields: object, message: string): void
        info?(fields: object, message: string): void
    }
}

const NOT_ROUTED =
    'a new release card was asked for, and the release is no longer routed to this channel: none is posted'
const NO_CARD = 'a new release card was asked for, and the release has no card now: none is posted'

interface Routed {
    releaseId: string
    event: CardEvent
    project: ProjectRow
    config: ProjectConfig
    revision: number
    revisionId: string
    signal: AbortSignal
    /** What the routing left of the budget of a card's conditions. */
    left: number
    /** How this job asks them. */
    judge: CardJudgement
    /** One channel's job for a new card; undefined for a job that asks for none. */
    anew: JobRow | undefined
    /** The cards that are there are edited, though nothing of the release changed, and none is posted. */
    redraw: boolean
}

export function releaseCardHandler(options: ReleaseCardOptions): JobHandler {
    const { store, clock, ids, log } = options
    const { channelCard, cardSender, underLease, attempt, finish } = cardDelivery(options)

    return async (job, { signal }) => {
        const payload = (job.payload ?? {}) as {
            releaseId?: unknown
            channels?: unknown
            newCard?: unknown
            split?: unknown
            posting?: unknown
            refused?: unknown
            recorded?: unknown
            redraw?: unknown
        }
        const { releaseId, newCard, split, posting, refused, recorded } = payload
        // Queued for cards that offer nothing to press, after their project was restored.
        const redraw = payload.redraw === true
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
            (payload.redraw !== undefined && typeof payload.redraw !== 'boolean') ||
            (redraw && newCard) ||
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

        // The cards have what the routing leaves of this: the two are one job's conditions.
        const work = newWorkBudget()
        const deploymentRuns = await store.listDeploymentRuns(scope, project.id, [release.id])
        const routed = routeEvent(
            config,
            {
                event: releaseEventNamespace(release, config, event, deploymentRuns),
                project: projectNamespace(project, config),
                now: clock.now()
            },
            undefined,
            work
        )

        for (const failed of routed.failed) {
            log.warn(
                // The code or class only: the engine's message can quote the values the condition read.
                {
                    project: project.slug,
                    route: failed.routeId,
                    code: failed.code,
                    errorName: failed.errorName
                },
                routeLeftOut('release', failed)
            )
        }

        if (newCard && !only) {
            return holdChannels(job, scope, releaseId, routed.channels)
        }

        const context: Routed = {
            releaseId,
            event,
            left: work.left,
            judge: cardJudgement(),
            project,
            config,
            revision: published.number,
            revisionId: published.id,
            signal,
            anew: newCard ? job : undefined,
            redraw
        }
        const outcomes: Outcome[] = []

        for (const channel of routed.channels) {
            if (only && !only.includes(channel.id)) {
                continue
            }

            outcomes.push(await attempt(channel.id, () => deliver(job, channel, context)))
        }

        if (context.anew && outcomes.length === 0) {
            log.warn({ jobId: job.id, releaseId, channel: (only as string[])[0] }, NOT_ROUTED)
        }

        await finish(job, signal, outcomes, {
            type: RELEASE_CARD_JOB,
            payload: (channels) => ({ releaseId, channels, ...(redraw && { redraw }) }),
            busy: 'Another card job is posting this release’s card.',
            moved: 'The release changed while its card was being routed.',
            anew: newCard === true
        })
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
        // For one channel, or for none: the request's own job, and the one that holds the channels.
        const id = derivedJobId(RELEASE_CARD_JOB, job.id, channel)
        const { releaseId } = payload

        await store.enqueue({
            id,
            orgId: scope.orgId,
            type: RELEASE_CARD_JOB,
            payload,
            runAt: clock.now(),
            // Only that channel's other card jobs wait on a job for one channel.
            dedupeKey: channel ? channelCardJobKey(releaseId, channel, id) : newCardJobKey(releaseId, id),
            onDuplicate: 'once'
        })
    }

    /**
     * The release's card as the run it shows has it, brought up to date with the release as it is now;
     * nothing to send where there is no card to edit.
     */
    async function keepRunNews(
        scope: { orgId: string },
        runId: string,
        {
            channel,
            card,
            connection,
            updateMode,
            leased,
            holder,
            redraw,
            judge,
            left
        }: {
            channel: Channel
            card: CardNotifier
            connection: ConnectionRow
            updateMode: CardUpdateMode
            leased: CardMessageRow
            holder: string
            redraw: boolean
            judge: CardJudgement
            /** What the routing left of the budget of a card's conditions. */
            left: number
        }
    ): Promise<Sent | 'busy' | undefined> {
        const found = await readRunCard(
            store,
            { error: (fields, message) => log.warn(fields, message) },
            scope.orgId,
            runId,
            { draw: true }
        )
        const placement = found && runCardPlacements(found.facts.run).find((each) => each.card === 'release')

        if (!found || !placement || leased.platformRef === null || !editing(card.notifier)) return undefined

        const { message, threadKey, record, carried } = drawRunCard(found, placement, {
            channel,
            card,
            connection,
            updateMode,
            baseUrl: options.baseUrl,
            runActions: options.runActions,
            now: clock.now(),
            log,
            judge,
            left
        })
        const { edit } = cardSender({
            scope,
            projectId: found.facts.project.id,
            channel,
            card,
            leased,
            holder,
            anew: undefined,
            event: placement.event,
            carried,
            posting: carried,
            target: { mode: (channel.mode ?? 'app') as ChannelMode, address: channel.target },
            message,
            updateMode,
            threadKey,
            record,
            reposts: !redraw
        })

        return edit(card.notifier, leased.platformRef)
    }

    async function deliver(job: JobRow, channel: Channel, context: Routed): Promise<Outcome> {
        const scope = { orgId: job.orgId as string }
        const onTheWay = channelCardJobKey(context.releaseId, channel.id)

        // A new card on its way to this channel shows this write too: posted after this job's, it gets two.
        if (!context.anew && (await store.hasOpenJob(scope, onTheWay))) {
            return { kind: 'busy', channel: channel.id }
        }

        const { connection, card } = await channelCard(scope, context.project.id, channel, context.signal)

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

        return underLease(scope, channel.id, leased, holder, context.anew, () =>
            send(scope, channel, connection, card, leased, holder, context)
        )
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
    ): Promise<Sent | 'busy' | 'moved' | undefined> {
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
        // Where the card is now, posted the same way: anything else (another connection, space, mode or update
        // mode) is a new card, not an edit of the old one.
        const sameHome =
            leased.connectionId === connection.id &&
            leased.target === channel.target &&
            leased.channelMode === mode &&
            leased.updateMode === updateMode
        // A new card may be out and unrecorded: the one in the row is then not the newest, and a post that
        // takes its place says so too, until a card is recorded.
        const newer = leased.lapsedSend?.startsWith(NEW) === true
        const now = clock.now()

        // Ahead of the card drawn below: one that keeps a run's news asks the conditions for itself.
        if (!anew && updateMode === 'in_place' && sameHome && !newer && leased.runId !== null) {
            const at = await store.getReleaseNewsAt(scope, release.id)
            const run = await store.viewRun(scope, { id: leased.runId })
            const current = run && !builtAgain(release, run.releaseRevision ?? release.revision)

            // The card shows news of a run of this build that came after the release's: that stays.
            if (current && (at === undefined || runNewsAt(run, null) > at)) {
                // Drawn from this release and configuration already: a retry or a deferral of this job.
                const drawn =
                    !context.redraw &&
                    leased.releaseVersion === release.rowVersion &&
                    leased.configRevisionId === context.revisionId

                return drawn
                    ? undefined
                    : keepRunNews(scope, run.id, {
                          channel,
                          card,
                          connection,
                          updateMode,
                          leased,
                          holder,
                          redraw: context.redraw,
                          judge: context.judge,
                          left: context.left
                      })
            }
        }

        const judged = {
            release,
            config: context.config,
            project: context.project,
            now,
            // Read under the lease, as the release is: the card says where it has been deployed by now.
            deploymentRuns: await store.listDeploymentRuns(scope, context.project.id, [release.id])
        }
        // What the rules say of each environment, asked once for the buttons and the recommendations. An
        // archived project's rules recommend nothing: nothing of it can be run.
        const answers =
            event === 'release.ready' && !context.project.archived
                ? context.judge({ ...judged, revision: context.revision, left: context.left })
                : undefined
        const places = answers?.places ?? []
        // Asked before the buttons, which not every channel takes, so that every channel is recommended the same.
        const recommendations = releaseRecommendations({ ...judged, places })
        // A release that failed has nothing to run, nor has an archived project. A webhook cannot send a press
        // back (08 §10.1).
        const buttons = options.runActions && mode !== 'webhook' ? answers?.buttons() : undefined
        if (places.length > 0 && answers?.spent()) {
            log.warn({ project: context.project.slug, channel: channel.id }, CARD_SPENT)
        }
        const input = releaseCardInput({
            ...judged,
            event,
            channel,
            revision: context.revision,
            baseUrl: options.baseUrl,
            orgId: context.project.orgId,
            recommendations,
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
        // Its own thread per channel: two channels on one space do not reply in each other's thread.
        const threadKey = `grant-${channel.id}-${context.releaseId}`
        const record = (ref: MessageRef | null) => ({
            ref,
            drawnArchived: context.project.archived,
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

        const { post, edit } = cardSender({
            scope,
            projectId: context.project.id,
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
            // Restoring a project draws cards again where they are: it posts none for one that is gone.
            reposts: !context.redraw
        })

        if (anew) {
            return post()
        }

        if (context.redraw) {
            if (updateMode !== 'in_place' || !sameHome || newer || leased.platformRef === null)
                return undefined
            return editing(card.notifier) ? edit(card.notifier, leased.platformRef) : undefined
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

        if (updateMode === 'in_place' && editing(card.notifier)) {
            return edit(card.notifier, leased.platformRef)
        }

        // A thread gets the next event as a reply, and so does a rebuild (a new revision) of the same event; `new`
        // posts them again. The same event of the same build is already there.
        return leased.lastEvent === event && leased.releaseRevision === release.revision ? undefined : post()
    }
}
