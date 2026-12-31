// SPDX-License-Identifier: Apache-2.0
// `POST /hooks/{connectionId}` (09 §7.3, 11 §9): what a chat platform sends. The connector checks the request
// before anything reads its body. A button press changes nothing here: the person who pressed is answered
// privately with a link to confirm in Grant (D-12.23), as Google Chat does not sign what was pressed. A
// message is answered with what is ready to release (chat-readiness.ts).

import { connectionRefusal } from '@grantgate/config-model'
import {
    ConnectorError,
    type ConnectorModule,
    type InboundRequest,
    type InteractionContext,
    type InteractionReply,
    type MessageRef,
    type NormalizedEvent,
    type Notifier
} from '@grantgate/connector-sdk'
import { type Clock, grantPage, releaseCardKey } from '@grantgate/core'
import type { CardMessageStore, ConnectionStore, InboundConnection } from '@grantgate/db'
import { type Context, Hono } from 'hono'
import { type ReadinessOptions, type ReadinessReads, readiness } from './chat-readiness.ts'
import type { ClientIp } from './client-ip.ts'
import {
    type ConnectorRuntimeOptions,
    connectorContext,
    limitedLog,
    takesHooks
} from './connector-runtime.ts'
import { MODULES } from './connectors.ts'
import { errorFields } from './error-text.ts'
import { BodyNotReceived, BodyTooLarge, boundedBody } from './hook-body.ts'
import { confidential } from './link-routes.ts'
import type { LinkTokens } from './link-token.ts'
import { cursorUuid } from './paging.ts'
import { type Outdated, type PressedReads, readPressed } from './pressed.ts'
import { type Problem, problem } from './problem.ts'
import { clientKey, rateLimit } from './rate-limit.ts'

/** Checking and answering one request, Google's signing keys included. */
const HOOK_TIMEOUT_MS = 10_000
/** Verified requests of one connection (09 §15.2). */
const VERIFIED_PER_MINUTE = 600
/**
 * Refused requests of one connection from one address that are logged and told why. Also the lines written
 * about one connection that cannot be checked, and the connector's own for one address.
 */
const REFUSED_PER_MINUTE = 60
/** The connector's own lines about one connection, whatever the addresses that cause them. */
const CONNECTOR_LINES_PER_MINUTE = 300

interface HookLog {
    info(fields: object, message: string): void
    warn(fields: object, message: string): void
    error(fields: object, message: string): void
}

export interface HookOptions extends Pick<ReadinessOptions, 'auth' | 'readinessTimeoutMs'> {
    store: Pick<ConnectionStore, 'getInboundConnection' | 'getConnection'> &
        Pick<CardMessageStore, 'listCardMessages'> &
        PressedReads &
        ReadinessReads
    runtime: ConnectorRuntimeOptions
    tokens: LinkTokens
    /** GRANT_BASE_URL. */
    baseUrl: string
    /** Set only where a run that is started is also sent: without it no press gets a link. */
    runActions?: boolean
    clock: Clock
    log: HookLog
    modules?: ReadonlyMap<string, ConnectorModule>
    timeoutMs?: number
}

/** Past the verified requests a connection may send in a minute. */
class OverLimit extends Error {}

const notServed: Problem = {
    status: 404,
    code: 'not_found',
    title: 'Not found',
    detail: 'This address receives no events. Check the endpoint URL against the connection’s page in Grant.'
}
const unverified: Problem = {
    status: 401,
    code: 'hook.unverified',
    title: 'Request not verified',
    detail: 'The request did not pass the check for this connection. Grant’s log says which setting does not match.'
}
const tooMany: Problem = {
    status: 429,
    code: 'rate_limited',
    title: 'Too many requests',
    detail: 'Send it again in a minute.'
}

const OUTDATED: Record<Outdated, string> = {
    project_archived: 'This project is archived, so nothing can be run in it.',
    release_changed: 'This card is out of date: the release has changed since it was posted.',
    action_unavailable: 'This card is out of date: that action is not available for this release any more.',
    config_invalid:
        'Grant cannot read this project’s published configuration. Ask a project builder to publish it again.'
}

const only = (text: string, link?: { label: string; url: string }): InteractionReply => ({
    kind: 'ephemeral',
    text,
    ...(link && { link })
})

const sameMessage = (one: MessageRef, other: MessageRef) =>
    Object.keys(one).length === Object.keys(other).length &&
    Object.entries(one).every(([key, value]) => other[key] === value)

/**
 * Whether another message than the pressed one shows the release as it is now, where the press came from. A
 * read that fails costs only that word of it.
 */
async function shownElsewhere(
    { store, log }: HookOptions,
    connection: InboundConnection,
    { projectId, release }: { projectId: string; release: { id: string; revision: number } },
    { channel, messageRef }: InteractionContext
) {
    // Without knowing which message was pressed, the one meant could be that one.
    if (!messageRef) return false

    try {
        const cards = await store.listCardMessages(
            { orgId: connection.orgId },
            projectId,
            releaseCardKey(release.id)
        )
        const current = cards.flatMap(({ target, releaseRevision, platformRef }) =>
            target === channel && releaseRevision === release.revision && platformRef ? [platformRef] : []
        )

        return current.length > 0 && !current.some((ref) => sameMessage(ref, messageRef))
    } catch (error) {
        log.warn(
            { connectionId: connection.id, ...errorFields(error) },
            'could not read the cards of a release'
        )
        return false
    }
}

/** What the person who pressed is told. Reads only. */
async function answerPress(
    options: HookOptions,
    connection: InboundConnection,
    button: Extract<NormalizedEvent, { type: 'interaction.button' }>['button'],
    context: InteractionContext
): Promise<InteractionReply> {
    const { store, tokens, baseUrl, runActions, log } = options

    // Before anything is read of the release: a card posted while runs were on keeps its buttons.
    if (!runActions) {
        return only('Runs are not turned on here, so nothing was started. Ask your Grant administrator.')
    }

    const { op, releaseId, actionId } = button

    if (op !== 'run' && op !== 'request') {
        return only(
            'Nothing is approved, rejected or cancelled from chat. Open the run in Grant: the buttons of a newer card lead there.'
        )
    }

    if (!releaseId || !actionId) {
        return only('Grant cannot read this button. Use the buttons on a newer card.')
    }

    const environmentId = button.environmentId ?? null
    const pressed = await readPressed(store, {
        orgId: connection.orgId,
        releaseId,
        releaseRevision: button.releaseRevision,
        actionId,
        environmentId
    })

    if (!pressed) {
        // The ids are not logged: they came from the request, and may be another organization's.
        log.warn(
            { connectionId: connection.id, reason: 'release_not_in_organization' },
            'a button points at no release of this organization'
        )
        return only('This button does not match a release here. Use the buttons on a newer card.')
    }

    const { release, project, action, environment, outdated } = pressed
    const limits = await store.getConnection({ orgId: connection.orgId }, connection.id)

    // The connection may have been limited since the card was posted: a project that may no longer use it is
    // told nothing of its release through it, whatever else is true of the press.
    if (!limits || connectionRefusal(limits, project.id, 'not_judged')) {
        return only('This card is no longer connected here. Open Grant instead.')
    }

    if (outdated || !action) {
        const elsewhere =
            outdated === 'release_changed' &&
            (await shownElsewhere(options, connection, { projectId: project.id, release }, context))
        const said = OUTDATED[outdated ?? 'action_unavailable']
        const next = 'Another card in this space shows where this release stands now.'

        return only(elsewhere ? `${said} ${next}` : said, {
            label: 'Open the release',
            url: grantPage(
                { baseUrl, orgId: connection.orgId },
                `/projects/${encodeURIComponent(project.slug)}/releases/${release.id}`
            )
        })
    }

    const { token } = tokens.sign({
        orgId: connection.orgId,
        projectId: project.id,
        releaseId: release.id,
        releaseRevision: release.revision,
        actionId,
        environmentId
    })
    const where = environment ? ` on ${environment.name}` : ''

    return only(
        `To run “${action.label}” for ${release.tag}${where}, confirm it in Grant. Sign in with an account of this organization that may run it. The link works for 24 hours.`,
        { label: 'Confirm in Grant', url: `${baseUrl.replace(/\/+$/, '')}/l/${token}` }
    )
}

export function hookRoutes(options: HookOptions & { clientIp: ClientIp }): Hono {
    const { store, runtime, clock, log, clientIp } = options
    const modules = options.modules ?? MODULES
    const verifiedRate = rateLimit({ max: VERIFIED_PER_MINUTE, windowMs: 60_000, clock })
    const perMinute = () => rateLimit({ max: REFUSED_PER_MINUTE, windowMs: 60_000, clock })
    const refusals = perMinute()
    const outages = perMinute()
    const connectorLines = perMinute()
    const connectionLines = rateLimit({ max: CONNECTOR_LINES_PER_MINUTE, windowMs: 60_000, clock })
    const answerMessage = readiness(options)
    const app = new Hono()

    /**
     * Every request is checked, whatever came before it from its address: behind one proxy, Google's requests
     * share an address with everyone's. Past the limit a refusal is only cheaper to give: 429, no log line.
     */
    function refuse(c: Context, key: string, answer: Problem, fields: object) {
        if (!refusals.take(key)) return problem(c, tooMany, { 'retry-after': '60' })

        log.warn(fields, 'refused a request to a hook')

        if (refusals.spent(key)) {
            log.warn(
                fields,
                'further refusals from this address are answered without a log line for a minute'
            )
        }

        return problem(c, answer)
    }

    app.use('*', confidential)
    app.post('/:connectionId', async (c) => {
        const id = cursorUuid(c.req.param('connectionId'))
        // Without ':' the limiter takes the whole as one client, the /64 of an IPv6 address already applied.
        const address = clientKey(clientIp(c) ?? 'unknown').replaceAll(':', '.')
        const connection = id ? await store.getInboundConnection(id) : undefined
        const module = connection && modules.get(connection.kind)
        const chat = module && takesHooks(module.manifest)

        if (!connection || !module || !chat || connection.status === 'disabled') {
            return refuse(c, `none|${address}`, notServed, {
                reason: 'no_such_hook',
                ...(id && { connectionId: id })
            })
        }

        const key = `${connection.id}|${address}`
        const signal = AbortSignal.any([
            c.req.raw.signal,
            AbortSignal.timeout(options.timeoutMs ?? HOOK_TIMEOUT_MS)
        ])
        // The connector says what to set right when it refuses a token; past the limit nothing is written.
        const lines = limitedLog(
            runtime.log,
            () => !refusals.spent(key) && connectorLines.take(key) && connectionLines.take(connection.id)
        )
        const context = connectorContext({ ...runtime, log: lines }, connection, signal)
        const { inbound, notifier } = module.create(context)

        if (!inbound || !notifier) throw new Error(`The ${connection.kind} connector serves no chat.`)

        const request: InboundRequest = {
            method: c.req.method,
            url: new URL(c.req.url),
            headers: c.req.raw.headers,
            // Google Chat's connector asks for the body once the token has passed, so this counts verified
            // requests before their bytes are taken. One that signs the body would have to be counted later.
            body: boundedBody(c.req.raw, signal, () => {
                if (!verifiedRate.take(connection.id)) throw new OverLimit()
            }),
            receivedAt: clock.now()
        }
        let events: NormalizedEvent[]

        try {
            const verified = await inbound.verify(request)

            if (!verified.ok) {
                const fields = { connectionId: connection.id, reason: verified.reason }

                if (verified.reason !== 'unavailable') return refuse(c, key, unverified, fields)

                // Anyone can cause one of these while Google cannot be reached.
                if (outages.take(connection.id)) {
                    log.warn(fields, 'could not check a request to a hook')

                    if (outages.spent(connection.id)) {
                        log.warn(fields, 'further failures to check are not logged for a minute')
                    }
                }

                return problem(
                    c,
                    {
                        status: 503,
                        code: 'hook.unavailable',
                        title: 'Cannot check the request just now',
                        detail: 'Send it again shortly.'
                    },
                    { 'retry-after': '5' }
                )
            }

            events = await inbound.parse(request, verified)
        } catch (error) {
            if (error instanceof OverLimit) return problem(c, tooMany, { 'retry-after': '60' })

            if (error instanceof BodyNotReceived) {
                log.warn({ connectionId: connection.id }, 'a request to a hook ended before its body arrived')
                return problem(c, {
                    status: error.byDeadline ? 408 : 400,
                    code: 'hook.body_not_received',
                    title: 'Body not received',
                    detail: 'Grant did not get the whole request. Send it again.'
                })
            }

            if (error instanceof BodyTooLarge) {
                return problem(c, {
                    status: 413,
                    code: 'request.too_large',
                    title: 'Request too large',
                    detail: 'Send no more than 1 MiB.'
                })
            }

            if (error instanceof ConnectorError && error.code === 'invalid_request') {
                // The connector's own words, which quote nothing of the request.
                log.warn({ connectionId: connection.id, error: error.message }, 'could not read a hook event')
                return problem(c, {
                    status: 400,
                    code: 'hook.unreadable',
                    title: 'Cannot read the event',
                    detail: error.message
                })
            }

            throw error
        }

        // Chat sends one event a request.
        const [event] = events

        if (event?.type === 'interaction.message') {
            return answer(c, notifier, await answerMessage(connection, event, signal), event.context)
        }
        if (event?.type !== 'interaction.button') return c.json({})

        return answer(c, notifier, await reply(connection, event.button, event.context), event.context)
    })

    async function reply(
        connection: InboundConnection,
        button: Parameters<typeof answerPress>[2],
        context: InteractionContext
    ): Promise<InteractionReply> {
        try {
            return await answerPress(options, connection, button, context)
        } catch (error) {
            // Chat shows its own vague message for a failure: the person is told what to do instead.
            log.error(
                { connectionId: connection.id, ...errorFields(error) },
                'could not answer a button press'
            )
            return only('Grant could not check this just now. Press the button again in a moment.')
        }
    }

    function answer(c: Context, notifier: Notifier, sent: InteractionReply, context: InteractionContext) {
        const { status, headers, body } = notifier.reply(sent, context)

        for (const [name, value] of Object.entries(headers)) c.header(name, value)

        return c.body(JSON.stringify(body), status as 200)
    }

    return app
}
