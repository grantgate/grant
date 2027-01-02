// SPDX-License-Identifier: Apache-2.0
// "Send a test card": one card to one channel, sent once and inside the request, the way a card job sends
// one, so that a builder sees the channel gets cards before a release does.

import type { TestCardInput } from '@grantgate/card-model'
import { channelTestStanding } from '@grantgate/config-model'
import { grantPage, type IdGenerator } from '@grantgate/core'
import type { ConnectionStore, ProjectRow } from '@grantgate/db'
import type { Words } from '@grantgate/words'
import { type Context, Hono } from 'hono'
import type { z } from 'zod'
import { describe } from './api-docs.ts'
import { type CardDeliveryOptions, type ChannelPace, channelReach } from './card-delivery.ts'
import * as api from './channel-test.docs.ts'
import { type ChannelTestEvent, wentTo } from './channel-test-event.ts'
import { CHANNEL_TEST_TIMEOUT_MS, notStarted, sendTestCard, unlessStopped } from './channel-test-send.ts'
import * as text from './channel-test-sentences.ts'
import { type ClientIp, callerOf } from './client-ip.ts'
import { type ConfigToolPorts, configurableProject, triedConfig } from './config-tools.ts'
import { errorFields } from './error-text.ts'
import { problem } from './problem.ts'
import { rateLimit } from './rate-limit.ts'

/** A person's tests in a minute, to each server process. */
const PER_MINUTE = 5
export interface ChannelTestOptions extends ConfigToolPorts {
    store: ConfigToolPorts['store'] & Pick<ConnectionStore, 'getConnection'>
    notifierFor: CardDeliveryOptions['notifierFor']
    /** The one the card jobs heed: a chat that asked to slow down is left alone by both. */
    pace: ChannelPace
    ids: IdGenerator
    /** GRANT_BASE_URL. */
    baseUrl: string
    clientIp: ClientIp
    log: { warn(fields: object, message: string): void }
    onEvent?: (event: ChannelTestEvent) => void
    timeoutMs?: number
}

export function channelTestRoutes(options: ChannelTestOptions): Hono {
    const app = new Hono()
    const { store, clock, ids, pace, log, baseUrl, clientIp, onEvent } = options
    const limit = options.timeoutMs ?? CHANNEL_TEST_TIMEOUT_MS
    const rate = rateLimit({ max: PER_MINUTE, windowMs: 60_000, clock })
    /** The channels a test is being sent to now. */
    const sending = new Set<string>()

    const refuse = (
        c: Context,
        status: 404 | 409 | 429,
        code: string,
        said: { title: string; detail: string; words: Words },
        wait?: number
    ) => problem(c, { status, code, ...said }, wait === undefined ? {} : { 'retry-after': String(wait) })

    /** What is saved: the draft where one is open, else what is published, and the published one beside it. */
    async function saved(c: Context, project: ProjectRow) {
        // The draft first: published between the two reads, what was read as the draft is what is published.
        const open = await store.getOpenRevision(project.id)
        const draft = open ? await triedConfig(c, store, project, 'draft') : undefined
        if (draft && !draft.ok) return draft
        const live = project.publishedRevisionId
            ? await triedConfig(c, store, project, 'published')
            : undefined
        if (live && !live.ok) return live

        return { ok: true as const, tested: draft?.config ?? live?.config, published: live?.config }
    }

    app.post('/:project/channels/:channel/test', describe(api.testChannel))
    app.post('/:project/channels/:channel/test', async (c) => {
        c.header('cache-control', 'no-store')
        const allowed = await configurableProject(c, options, 'test its channels', 'channels')
        if (!allowed.ok) return allowed.response
        const { project, userId, userName } = allowed

        if (!rate.take(userId)) return refuse(c, 429, 'rate_limited', text.tooMany(PER_MINUTE), 60)
        if (project.archived) return refuse(c, 409, 'project.archived', text.archived(project.slug))

        const read = await saved(c, project)
        if (!read.ok) return read.response
        const { tested, published } = read
        const channelId = c.req.param('channel')
        const channel = tested?.channels.find((item) => item.id === channelId)

        if (!tested || !channel) return refuse(c, 404, 'not_found', text.noChannel(channelId))

        const standing = channelTestStanding(tested, published, channel.id)

        if (standing === 'publish_first') {
            return refuse(c, 409, 'channel.unpublished', text.unpublished(channel.id))
        }

        // Where something is protected, the card says of the channel only what has been published.
        const worded = standing === 'as_published' && published ? published : tested
        const shown = worded.channels.find((item) => item.id === channel.id) ?? channel
        const key = `${project.id} ${channel.id}`

        if (sending.has(key)) return refuse(c, 409, 'channel.test_running', text.running(channel.id))

        sending.add(key)
        const stop = new AbortController()
        const timer = setTimeout(() => stop.abort(new DOMException('Out of time', 'TimeoutError')), limit)

        try {
            const { orgId } = project
            const reach = channelReach(
                { store, notifierFor: options.notifierFor, clock, pace },
                { orgId },
                project.id,
                channel,
                stop.signal
            )
            const reached = await unlessStopped(reach, stop.signal)

            if (reached && !reached.ok) {
                if (reached.why !== 'held') {
                    const why = text.unreachable(channel, reached)
                    return refuse(c, 409, 'channel.unavailable', why)
                }
                const wait = Math.ceil(reached.left / 1000)
                return refuse(c, 429, 'rate_limited', text.held(wait), wait)
            }

            const input: TestCardInput = {
                cardKey: `test:${ids.next()}`,
                locale: shown.locale,
                timezone: shown.timezone ?? worded.project.timezone,
                project: { name: project.name, slug: project.slug },
                channel: { name: shown.name, id: shown.id },
                sentBy: userName,
                sentAt: clock.now(),
                grantUrl: grantPage({ baseUrl, orgId }, `/projects/${project.slug}/configure/channels`)
            }
            const about = { projectId: project.id, channel: channel.id }
            let answer = notStarted()

            if (reached) {
                const { card } = reached
                const send = { card, projectId: project.id, channel, input, pace, clock, log }
                answer = await sendTestCard(send, stop.signal)
            } else {
                log.warn(about, 'a test card: the connection was not read in time')
            }

            try {
                onEvent?.({
                    type: 'channel.tested',
                    orgId,
                    projectId: project.id,
                    channelId: channel.id,
                    outcome: answer.outcome,
                    ...wentTo(channel, answer.outcome),
                    actor: `user:${userId}`,
                    ...callerOf(c, clientIp)
                })
            } catch (error) {
                // The card has gone: the answer still says what became of it.
                log.warn(errorFields(error), 'could not record that a test card was sent')
            }

            return c.json(answer satisfies z.infer<typeof api.channelTested>)
        } finally {
            clearTimeout(timer)
            sending.delete(key)
        }
    })

    return app
}
