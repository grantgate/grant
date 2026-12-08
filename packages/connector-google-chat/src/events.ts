// SPDX-License-Identifier: Apache-2.0
// Chat events as NormalizedEvents (.plan/11 §20.4). Add-on events nest under `chat` with the pressed
// button's parameters in `commonEventObject`; plain Chat app events carry a `type`. The actor's email is
// the one thing identity linking trusts (D-19), so it comes from a verified token wherever Chat gives one.

import { BUTTON_OPS, type ButtonOp, type ButtonPayload } from '@grantgate/card-model'
import {
    type ChatActor,
    type ConnectorContext,
    ConnectorError,
    type InboundRequest,
    type InteractionContext,
    type NormalizedEvent
} from '@grantgate/connector-sdk'
import { verifyIdToken } from './verify.ts'

type Json = Record<string, unknown>

const object = (value: unknown): Json =>
    value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {}
const text = (value: unknown) => (typeof value === 'string' ? value : undefined)

const unreadableButton = () =>
    new ConnectorError(
        'invalid_request',
        'This button is not one Grant can read: it may come from an older card.',
        {
            retryable: false,
            sentToProvider: 'no',
            hint: 'Open the release in Grant and use the buttons there.'
        }
    )

/** The canonical payload from a button's string parameters (08 §9.2); anything else is refused. */
export function buttonPayload(parameters: Record<string, string>): ButtonPayload {
    const { v, op, rev, releaseId, actionId, environmentId, runId } = parameters

    if (v !== '1' || !BUTTON_OPS.includes(op as ButtonOp) || !/^\d{1,9}$/.test(rev ?? '')) {
        throw unreadableButton()
    }

    const ids = { releaseId, actionId, environmentId, runId }

    for (const value of Object.values(ids)) {
        if (value !== undefined && (value === '' || value.length > 200)) {
            throw unreadableButton()
        }
    }

    return {
        op: op as ButtonOp,
        rev: Number(rev),
        ...Object.fromEntries(Object.entries(ids).filter(([, value]) => value !== undefined))
    }
}

/** String parameters from a map or a `[{ key, value }]` list. */
function parametersOf(...sources: unknown[]): Record<string, string> {
    const out: Record<string, string> = {}

    for (const source of sources) {
        if (Array.isArray(source)) {
            for (const entry of source) {
                const { key, value } = object(entry)

                if (typeof key === 'string' && typeof value === 'string') {
                    out[key] = value
                }
            }
        } else {
            for (const [key, value] of Object.entries(object(source))) {
                if (typeof value === 'string') {
                    out[key] = value
                }
            }
        }
    }

    return out
}

/**
 * The add-on's user, with the email from the user's ID token when Chat sends one and it verifies. Chat
 * signs the request, not the body, so the body's own email is not proof of who pressed (PV-14).
 */
async function addonActor(
    ctx: ConnectorContext,
    user: Json,
    userIdToken: string | undefined
): Promise<ChatActor> {
    const base: ChatActor = {
        provider: 'google_chat',
        externalId: text(user.name) ?? '',
        emailVerified: false,
        ...(text(user.displayName) && { displayName: text(user.displayName) })
    }

    if (!userIdToken) {
        return base
    }

    const verified = await verifyIdToken(ctx, userIdToken)

    if (
        !verified.ok ||
        verified.claims.email_verified !== true ||
        typeof verified.claims.email !== 'string'
    ) {
        ctx.log.warn('The user ID token in a Google Chat event did not verify; the actor has no email', {
            reason: verified.ok ? 'email not verified' : verified.reason
        })
        return base
    }

    return { ...base, email: verified.claims.email.toLowerCase(), emailVerified: true }
}

/**
 * A plain Chat app has no user token: the email is the one Chat puts in the event, trusted because Chat
 * signed the request (D-11.16).
 */
function chatAppActor(user: Json): ChatActor {
    const email = text(user.email)

    return {
        provider: 'google_chat',
        externalId: text(user.name) ?? '',
        emailVerified: email !== undefined,
        ...(email && { email: email.toLowerCase() }),
        ...(text(user.displayName) && { displayName: text(user.displayName) })
    }
}

function context(actor: ChatActor, space: unknown, message: unknown): InteractionContext {
    const channel = text(object(space).name)
    const name = text(object(message).name)

    return { actor, ...(channel && { channel }), ...(name && { messageRef: { name } }) }
}

export async function parseChatEvent(
    ctx: ConnectorContext,
    request: InboundRequest,
    deliveryId: string
): Promise<NormalizedEvent[]> {
    let body: Json

    try {
        body = object(JSON.parse(new TextDecoder().decode(request.rawBody)))
    } catch {
        throw new ConnectorError('invalid_request', 'The Google Chat event is not valid JSON.', {
            retryable: false,
            sentToProvider: 'no',
            hint: 'A proxy in front of Grant may have changed the request body.'
        })
    }

    // The body's shape decides, not the setting: a wrong setting shows up in the health checks instead.
    if ('chat' in body) {
        const chat = object(body.chat)
        const user = object(chat.user)
        const actor = await addonActor(ctx, user, text(object(body.authorizationEventObject).userIdToken))
        const clicked = object(chat.buttonClickedPayload)
        const said = object(chat.messagePayload)
        const command = object(chat.appCommandPayload)
        const added = object(chat.addedToSpacePayload)

        if ('buttonClickedPayload' in chat) {
            return [
                {
                    type: 'interaction.button',
                    deliveryId,
                    button: buttonPayload(parametersOf(object(body.commonEventObject).parameters)),
                    context: context(actor, clicked.space, clicked.message)
                }
            ]
        }

        if ('messagePayload' in chat || 'appCommandPayload' in chat) {
            const payload = 'messagePayload' in chat ? said : command
            const message = object(payload.message)

            return [
                {
                    type: 'interaction.message',
                    deliveryId,
                    trigger: 'messagePayload' in chat ? 'mention' : 'command',
                    text: (text(message.argumentText) ?? text(message.text) ?? '').trim(),
                    context: context(actor, payload.space, payload.message)
                }
            ]
        }

        if ('addedToSpacePayload' in chat) {
            return [
                {
                    type: 'interaction.message',
                    deliveryId,
                    trigger: 'added',
                    text: '',
                    context: context(actor, added.space, undefined)
                }
            ]
        }

        return []
    }

    const actor = chatAppActor(object(body.user))
    const message = object(body.message)

    switch (body.type) {
        case 'CARD_CLICKED':
            return [
                {
                    type: 'interaction.button',
                    deliveryId,
                    button: buttonPayload(
                        parametersOf(object(body.action).parameters, object(body.common).parameters)
                    ),
                    context: context(actor, body.space, body.message)
                }
            ]
        case 'MESSAGE':
        case 'APP_COMMAND':
            return [
                {
                    type: 'interaction.message',
                    deliveryId,
                    trigger: body.type === 'MESSAGE' ? 'mention' : 'command',
                    text: (text(message.argumentText) ?? text(message.text) ?? '').trim(),
                    context: context(actor, body.space, body.message)
                }
            ]
        case 'ADDED_TO_SPACE':
            return [
                {
                    type: 'interaction.message',
                    deliveryId,
                    trigger: 'added',
                    text: '',
                    context: context(actor, body.space, undefined)
                }
            ]
        default:
            return []
    }
}
