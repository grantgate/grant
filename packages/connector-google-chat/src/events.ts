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
import type { GoogleChatConfig, Registration } from './config.ts'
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

const NUMBER = /^\d{1,9}$/

/** The canonical payload from a button's string parameters (08 §9.2); anything else is refused. */
export function buttonPayload(parameters: Record<string, string>): ButtonPayload {
    const { v, op, rev, releaseId, releaseRevision, actionId, environmentId, runId } = parameters

    if (
        v !== '1' ||
        !BUTTON_OPS.includes(op as ButtonOp) ||
        !NUMBER.test(rev ?? '') ||
        (releaseRevision !== undefined && !NUMBER.test(releaseRevision))
    ) {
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
        ...(releaseRevision !== undefined && { releaseRevision: Number(releaseRevision) }),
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

/** What an administrator checks, where an add-on's message proves no one. Said to who sent it. */
const NO_EMAIL =
    'Google Chat sent no email address with it: a Grant admin can check that the add-on asks for the scope to read the user’s email, and the connection’s “User token audiences”.'
const AUDIENCE_NOT_ALLOWED =
    'A Grant admin can check that “User token audiences” on the Google Chat connection holds the add-on’s OAuth client ID, as the Google Cloud console shows it.'

/**
 * The add-on's user, with an email only from the user's ID token, and only when that token is for this
 * add-on (`aud` in `userTokenAudiences`) and for the same user as the event (`sub` = the id in
 * `users/{id}`). Chat signs the request, not the body, so nothing in the body is proof of who pressed
 * (PV-14, D-11.23).
 */
async function addonActor(
    ctx: ConnectorContext,
    config: GoogleChatConfig,
    user: Json,
    userIdToken: string | undefined
): Promise<ChatActor> {
    const externalId = userId(user)
    const base: ChatActor = {
        provider: 'google_chat',
        externalId,
        emailVerified: false,
        identityProven: false,
        ...(text(user.displayName) && { displayName: text(user.displayName) })
    }

    if (!userIdToken) {
        return { ...base, identityHint: NO_EMAIL }
    }

    let verified: Awaited<ReturnType<typeof verifyIdToken>>

    try {
        verified = await verifyIdToken(ctx, userIdToken)
    } catch (error) {
        // Only a failure to load Google's keys is passed over; anything else is a bug and surfaces.
        if (!(error instanceof ConnectorError)) {
            throw error
        }

        // The email is optional: without Google's keys the press goes on, from an actor with no email.
        ctx.log.warn('Could not check the user ID token in a Google Chat event; the actor has no email', {
            error: (error as Error).message
        })
        return { ...base, identityUnavailable: true }
    }

    const claims = verified.ok ? verified.claims : {}
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
    // Without the scope to read it, a token holds no address.
    const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : ''
    // Of any other domain Google only checked the address once: `email_verified` says no more.
    const authoritative = email.endsWith('@gmail.com') || (typeof claims.hd === 'string' && claims.hd !== '')
    const problem = !verified.ok
        ? verified.reason
        : `users/${String(claims.sub)}` !== externalId
          ? 'token is for another user'
          : email === ''
            ? 'no email'
            : claims.email_verified !== true
              ? 'email not verified'
              : !audiences.some((aud) => typeof aud === 'string' && config.userTokenAudiences.includes(aud))
                ? 'audience not allowed'
                : undefined

    if (problem) {
        // The audience is no secret, but it came with the event's body, which Chat does not sign: it may be
        // another app's, whose tokens must prove no one (D-11.23).
        ctx.log.warn('The user ID token in a Google Chat event was not used; the actor has no email', {
            reason: problem,
            ...(verified.ok && { aud: claims.aud, allowed: config.userTokenAudiences }),
            ...(problem === 'audience not allowed' && {
                hint: authoritative
                    ? 'Allow only the add-on’s own OAuth client ID, as the Google Cloud console shows it. Never add an aud that differs from it.'
                    : 'The address in this token is of a domain Google does not vouch for, so allowing an audience would change nothing.'
            })
        })
        // A hint only where doing as it says could change the answer.
        const hint =
            problem === 'no email'
                ? NO_EMAIL
                : problem === 'audience not allowed' && authoritative
                  ? AUDIENCE_NOT_ALLOWED
                  : undefined

        return { ...base, ...(hint && { identityHint: hint }) }
    }

    // Google signed this token for this add-on and this user: the press is theirs (D-11.27).
    return {
        ...base,
        email,
        emailVerified: true,
        identityProven: true,
        ...(authoritative && { emailAuthoritative: true as const })
    }
}

/**
 * A plain Chat app has no user token, and Chat signs the request, not the body: a captured token could
 * carry any `user.email`, so the body's email is never treated as verified. People link their account
 * instead (20.7, D-11.23).
 */
function chatAppActor(user: Json): ChatActor {
    return {
        provider: 'google_chat',
        externalId: userId(user),
        emailVerified: false,
        // No user token exists for a plain Chat app: its presses are confirmed in Grant (D-11.27).
        identityProven: false,
        ...(text(user.displayName) && { displayName: text(user.displayName) })
    }
}

/**
 * The user's `users/…` name. An event without one has no one to link or act for, so it is refused
 * rather than given an empty id that every such event would share.
 */
function userId(user: Json): string {
    const name = text(user.name)

    if (!name || !/^users\/[^/\s]+$/.test(name)) {
        throw new ConnectorError(
            'invalid_request',
            'The Google Chat event does not say which user sent it.',
            {
                retryable: false,
                sentToProvider: 'no',
                hint: 'Chat sends the user with every interaction; if this repeats, check for a proxy that changes request bodies.'
            }
        )
    }

    return name
}

function context(actor: ChatActor, space: unknown, message: unknown): InteractionContext {
    const channel = text(object(space).name)
    const name = text(object(message).name)

    // Chat signs a bearer token, not the body: what was pressed is only as sure as the token is fresh,
    // so core confirms in Grant or refuses a reused credential (D-11.27).
    return { actor, requestSigned: false, ...(channel && { channel }), ...(name && { messageRef: { name } }) }
}

/**
 * The person's own conversation with the app, which needs no mention: it is its own trigger. A
 * `DIRECT_MESSAGE` space can be one between two people, which this is not; the older `type` `DM` is only
 * ever the app's, and counts where a space says nothing newer.
 */
const isDirect = (space: unknown) => {
    const { singleUserBotDm, spaceType, type } = object(space)

    if (singleUserBotDm !== undefined) return singleUserBotDm === true

    return spaceType === undefined && type === 'DM'
}

/** What a message event says of its space besides the trigger. */
const directly = (space: unknown) => (isDirect(space) ? { direct: true as const } : {})

const wrongShape = (registration: Registration) =>
    new ConnectorError(
        'invalid_request',
        `The request is not a ${registration === 'addon' ? 'Workspace add-on' : 'Chat app'} event, as this connection is set up for.`,
        {
            retryable: false,
            sentToProvider: 'no',
            hint: 'The signer on the connection belongs to the other kind of app: use the Service Account Email from this app’s Chat API configuration page.'
        }
    )

export async function parseChatEvent(
    ctx: ConnectorContext,
    config: GoogleChatConfig,
    request: InboundRequest,
    deliveryId: string
): Promise<NormalizedEvent[]> {
    const raw = await request.body()
    let body: Json

    try {
        body = object(JSON.parse(new TextDecoder().decode(raw)))
    } catch {
        throw new ConnectorError('invalid_request', 'The Google Chat event is not valid JSON.', {
            retryable: false,
            sentToProvider: 'no',
            hint: 'A proxy in front of Grant may have changed the request body.'
        })
    }

    // The connection's registration decides how the actor is trusted, never the body's shape: a body
    // that does not match it is refused (D-11.23).
    if (config.registration === 'addon') {
        if (!('chat' in body)) {
            throw wrongShape('addon')
        }

        const chat = object(body.chat)
        const handled = ['buttonClickedPayload', 'messagePayload', 'appCommandPayload', 'addedToSpacePayload']

        // Kinds Grant does not handle get no event (20.4), before any user or token is looked at.
        if (!handled.some((kind) => kind in chat)) {
            return []
        }

        const user = object(chat.user)
        const actor = await addonActor(
            ctx,
            config,
            user,
            text(object(body.authorizationEventObject).userIdToken)
        )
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
                    trigger:
                        'appCommandPayload' in chat
                            ? 'command'
                            : isDirect(payload.space)
                              ? 'direct'
                              : 'mention',
                    ...directly(payload.space),
                    text: (text(message.argumentText) ?? text(message.text) ?? '').trim(),
                    context: context(actor, payload.space, payload.message)
                }
            ]
        }

        // Added by a mention or a command, which Chat sends next: that one is answered.
        if ('addedToSpacePayload' in chat && added.interactionAdd !== true) {
            return [
                {
                    type: 'interaction.message',
                    deliveryId,
                    trigger: 'added',
                    ...directly(added.space),
                    text: '',
                    context: context(actor, added.space, undefined)
                }
            ]
        }

        return []
    }

    if ('chat' in body || typeof body.type !== 'string') {
        throw wrongShape('chat_app')
    }

    if (!['CARD_CLICKED', 'MESSAGE', 'APP_COMMAND', 'ADDED_TO_SPACE'].includes(body.type)) {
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
                    // A slash command to a plain Chat app arrives as MESSAGE with `slashCommand`.
                    trigger:
                        body.type === 'APP_COMMAND' || 'slashCommand' in message
                            ? 'command'
                            : isDirect(body.space)
                              ? 'direct'
                              : 'mention',
                    ...directly(body.space),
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
                    ...directly(body.space),
                    text: '',
                    context: context(actor, body.space, undefined)
                }
            ]
        default:
            return []
    }
}
