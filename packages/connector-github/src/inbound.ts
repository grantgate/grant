// SPDX-License-Identifier: Apache-2.0
// Webhooks at /hooks/{connectionId} (.plan/11 §17.6), a route the server does not have yet. The signature
// is checked over the raw bytes before anything reads the body.

import {
    type ConnectorContext,
    ConnectorError,
    fromHex,
    type InboundHandler,
    type InboundRequest,
    type NormalizedEvent,
    toHex
} from '@grantgate/connector-sdk'
import { mapWorkflowRun, type WorkflowRunJson } from './status.ts'

const RUN_ACTIONS = new Set(['requested', 'in_progress', 'completed'])

export function githubInbound(ctx: ConnectorContext): InboundHandler {
    return {
        async verify(request: InboundRequest) {
            const header = request.headers.get('x-hub-signature-256') ?? ''
            const secret = await ctx.secrets.getOptional('WEBHOOK_SECRET')

            if (!secret) {
                // Every delivery fails until WEBHOOK_SECRET is saved on the connection.
                return { ok: false, reason: 'missing_secret' }
            }

            if (!header.startsWith('sha256=')) {
                return { ok: false, reason: 'missing_signature' }
            }

            const given = fromHex(header.slice('sha256='.length))

            if (!given) {
                return { ok: false, reason: 'bad_signature' }
            }

            const expected = await ctx.crypto.hmacSha256(secret, await request.body())

            if (!ctx.crypto.timingSafeEqual(given, expected)) {
                return { ok: false, reason: 'bad_signature' }
            }

            // GitHub sends a delivery id; a signed body without one is still unique by its signature.
            return {
                ok: true,
                deliveryId: request.headers.get('x-github-delivery') ?? `sha256:${toHex(expected)}`
            }
        },

        async parse(request: InboundRequest, verified): Promise<NormalizedEvent[]> {
            const event = request.headers.get('x-github-event')
            const { deliveryId } = verified

            if (event === 'ping') {
                return [{ type: 'ping', deliveryId }]
            }

            if (event !== 'workflow_run') {
                // push, release and installation events arrive with release detection (a later phase).
                return []
            }

            const raw = await request.body()
            let parsed: unknown

            try {
                parsed = JSON.parse(new TextDecoder().decode(raw))
            } catch {
                throw new ConnectorError(
                    'invalid_request',
                    'The GitHub workflow_run delivery is not valid JSON.',
                    {
                        retryable: false,
                        sentToProvider: 'no',
                        hint: 'Redeliver it from the App’s Advanced settings; a proxy may have cut the body short.'
                    }
                )
            }

            const payload = (parsed ?? {}) as {
                action?: string
                workflow_run?: WorkflowRunJson & { repository?: { full_name?: string } }
                repository?: { full_name?: string }
            }
            const run = payload.workflow_run

            if (!run || !RUN_ACTIONS.has(payload.action ?? '') || typeof run.id !== 'number') {
                return []
            }

            const repo = payload.repository?.full_name ?? run.repository?.full_name

            return [
                {
                    type: 'run.status',
                    deliveryId,
                    externalRef: {
                        id: String(run.id),
                        ...(run.html_url && { url: run.html_url }),
                        ...(repo && { data: { repo } })
                    },
                    report: mapWorkflowRun(run)
                }
            ]
        }
    }
}
