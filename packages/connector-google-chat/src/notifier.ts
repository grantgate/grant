// SPDX-License-Identifier: Apache-2.0
// Google Chat as a notifier (.plan/11 §20.5–§20.10): renders with card-model, posts and updates through
// the Chat API or an incoming webhook, and answers interactions in the envelope each registration needs.

import {
    type ButtonPayload,
    type CardDocument,
    chatAnswerText,
    type Locale,
    renderGoogleChat,
    sanitizeValue,
    strings
} from '@grantgate/card-model'
import {
    type ChannelTarget,
    type ConnectorContext,
    ConnectorError,
    checkFailure,
    type HealthCheck,
    holdsUrl,
    type InteractionContext,
    type InteractionReply,
    type MessageRef,
    type Notifier,
    type NotifierRenderOptions,
    type PlatformResponse,
    type RenderedMessage,
    type ReplyLink,
    said
} from '@grantgate/connector-sdk'
import { CHAT_API, ChatClient, jsonObject, MESSAGE, SPACE } from './client.ts'
import type { GoogleChatConfig } from './config.ts'
import { checkOf, led, takes } from './health.ts'

const invalid = (message: string, hint: string) =>
    new ConnectorError('invalid_request', message, { retryable: false, sentToProvider: 'no', hint })

/** An incoming webhook URL for one space; anything else would send the space's credentials elsewhere. */
const WEBHOOK =
    /^https:\/\/chat\.googleapis\.com\/v1\/(spaces\/[A-Za-z0-9_-]+)\/messages\?(?=.*\bkey=)(?=.*\btoken=)[^#\s]*$/

/** Whether a secret's text is one, as it is read: with the spaces around it left off. */
export const isWebhookUrl = (text: string) => WEBHOOK.test(text.trim())

/** What to do where a text that was to be one is not. */
export const WEBHOOK_FROM = said('google_chat.webhook_from', {
    hint: 'Copy the webhook URL from the space’s Apps & integrations > Webhooks; it starts with https://chat.googleapis.com/v1/spaces/.'
})

/** Spaces whose membership one test asks about at once. */
const CHECKS_AT_ONCE = 5
/** No space is asked about later than this into a test: what is under way keeps the rest of its time. */
const START_WITHIN_MS = 25_000

/** Payloads of the card's interactive buttons, in the order they are shown. */
const buttonsOf = (card: CardDocument): ButtonPayload[] =>
    card.blocks.flatMap((block) =>
        block.type === 'actions'
            ? block.buttons.flatMap((button) => (button.payload ? [button.payload] : []))
            : []
    )

const respond = (body: unknown): PlatformResponse => ({
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body
})

/**
 * `config` is read only where the inbound settings matter: buttons in app mode and replies. A connection
 * that only posts through incoming webhooks needs no signer (D-11.25).
 */
export function googleChatNotifier(
    ctx: ConnectorContext,
    config: () => GoogleChatConfig,
    clientEmail: string | undefined
): Notifier {
    const client = new ChatClient(ctx, clientEmail)

    /**
     * An answer to a hook: its words as `text`, and its link as a button of a card, which has no markup to read
     * either way and keeps a long signed URL out of sight. The URL is byte for byte: a signed link's token
     * must arrive as it was made (D-11.27).
     */
    const answer = (text: string, link: ReplyLink | undefined, locale: Locale = 'en') => {
        const words = { text: chatAnswerText(text) }

        if (!link) {
            return words
        }

        if (!/^https:\/\/[^\s<>|]+$/.test(link.url)) {
            ctx.log.warn('Left out a reply link that is not a plain https URL', { op: 'reply' })
            // The words may say to press it. Added after them as it is, so the setting's name can be copied.
            return { text: `${words.text}  \n${strings(locale).chat.noLink}` }
        }

        const label = sanitizeValue(link.label).trim() || strings(locale).chat.message.openGrant
        const button = { text: label, onClick: { openLink: { url: link.url } } }
        const card = { sections: [{ widgets: [{ buttonList: { buttons: [button] } }] }] }

        return { ...words, cardsV2: [{ cardId: 'grant-link', card }] }
    }

    const render = (card: CardDocument, options: NotifierRenderOptions): RenderedMessage => {
        const { message, warnings } = renderGoogleChat(card, {
            mode: options.mode,
            // Add-ons send a press to the URL in `function`; a plain Chat app has one endpoint (20.5).
            // Webhook mode has no presses (its buttons are links), and a card without buttons needs no
            // inbound settings, so a connection that only posts works without them.
            buttonFunction:
                options.mode === 'webhook' || buttonsOf(card).length === 0
                    ? ''
                    : config().registration === 'addon'
                      ? ctx.hookUrl
                      : 'grant',
            ...(options.signedLink && { signedLink: options.signedLink })
        })

        return { body: message, warnings, buttons: buttonsOf(card) }
    }

    /** `{ name }` of the message Chat created. */
    async function created(response: Response): Promise<MessageRef> {
        // A body that is not JSON (a proxy's page) is the same case: posted, but nowhere to update it.
        const name = (await jsonObject(response))?.name

        if (typeof name !== 'string' || !MESSAGE.test(name)) {
            throw new ConnectorError(
                'unknown',
                'Google Chat accepted the message but did not say where it is.',
                {
                    retryable: false,
                    sentToProvider: 'yes',
                    // With a 2xx, this says the message was taken: it is posted, and only its name is lost.
                    providerStatus: response.status,
                    hint: 'The card was posted but cannot be updated in place; check for a proxy between Grant and chat.googleapis.com that changes responses.'
                }
            )
        }

        return { name }
    }

    // A card message is sent with no `text`. One that had it would have to say `markupSyntax` too, or the
    // app's setting would decide how it reads.
    async function post(
        target: ChannelTarget,
        message: RenderedMessage,
        options: { threadKey?: string } = {}
    ): Promise<MessageRef> {
        const body = {
            ...(message.body as Record<string, unknown>),
            ...(options.threadKey && { thread: { threadKey: options.threadKey } })
        }
        const reply = options.threadKey ? 'messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD' : ''

        // Only a secret's name or a space is gone on with, and nothing else is quoted: not even as the name
        // of a secret the connection lacks.
        if (holdsUrl(target.address)) {
            throw invalid(
                'The channel has a URL written as its target, so nothing was sent.',
                target.mode === 'webhook'
                    ? 'Replace it with the name of the secret that holds the webhook URL.'
                    : 'Replace it with the space’s name, such as spaces/AAAA. To post through the webhook instead, set “How it posts” to “Through an incoming webhook” and write the name of the secret that holds its URL.'
            )
        }
        if (!takes(target)) {
            throw target.mode === 'webhook'
                ? invalid(
                      'The target of the webhook channel is not the name of a secret, so nothing was sent.',
                      'Write the name of the secret that holds the webhook URL, such as RELEASE_HOOK_URL.'
                  )
                : invalid(
                      'The target of the channel is not a Google Chat space name, so nothing was sent.',
                      'Use the space name from its URL, such as spaces/AAAA.'
                  )
        }

        if (target.mode === 'webhook') {
            const url = (await ctx.secrets.get(target.address)).trim()

            if (!WEBHOOK.test(url)) {
                throw invalid(
                    `The secret ${target.address} is not a Google Chat incoming webhook URL.`,
                    WEBHOOK_FROM.hint
                )
            }

            const response = await client.call('POST', reply ? `${url}&${reply}` : url, {
                body,
                operation: 'google_chat.webhook',
                // By the secret's name: what is cut out of its value is not for errors and logs.
                what: target.address,
                auth: false
            })
            // Webhook messages cannot be updated (20.9): the ref says so, so core falls back (CARD-300).
            return { ...(await created(response)), via: 'webhook' }
        }

        const response = await client.call(
            'POST',
            `${CHAT_API}/${target.address}/messages${reply ? `?${reply}` : ''}`,
            { body, operation: 'google_chat.post', what: target.address }
        )

        return created(response)
    }

    return {
        render,
        post,

        async update(ref, message) {
            const name = ref.name ?? ''

            if (ref.via === 'webhook') {
                throw invalid(
                    'A message sent through an incoming webhook cannot be updated.',
                    'Use the Grant app on this channel to update cards in place, or post outcomes as new messages.'
                )
            }

            if (!MESSAGE.test(name)) {
                throw invalid(
                    `${name || 'The message reference'} is not a Google Chat message name.`,
                    'Post the card again.'
                )
            }

            // `fallbackText` cannot be updated, only `cardsV2` (and `text`, which Grant leaves empty).
            await client.call('PATCH', `${CHAT_API}/${name}?updateMask=cardsV2`, {
                body: { cardsV2: (message.body as { cardsV2?: unknown }).cardsV2 },
                operation: 'google_chat.update',
                what: name
            })
        },

        async sendDm(user, message) {
            // App authentication finds a direct message by the user's id only, not by email.
            if (!/^users\/\d+$/.test(user.externalId)) {
                ctx.log.info(
                    'Did not send a Google Chat direct message: the user is not known by a numeric id',
                    {
                        user: user.externalId,
                        hint: 'App authentication finds a direct message by users/{id} only; link the account from a press in Chat.'
                    }
                )
                return undefined
            }

            const response = await client.call(
                'GET',
                `${CHAT_API}/spaces:findDirectMessage?name=${encodeURIComponent(user.externalId)}`,
                { operation: 'google_chat.find_dm', what: user.externalId }
            )

            const name = response.status === 404 ? undefined : (await jsonObject(response))?.name

            if (typeof name !== 'string' || !SPACE.test(name)) {
                // Not an error: the user has never messaged the app. Logged, so a missing DM can be traced.
                ctx.log.info('No direct message with this Google Chat user; the message was not sent', {
                    user: user.externalId,
                    status: response.status
                })
                return undefined
            }

            return post({ mode: 'app', address: name }, message)
        },

        reply(reply: InteractionReply, context: InteractionContext): PlatformResponse {
            const addon = config().registration === 'addon'
            const message = (body: Record<string, unknown>) =>
                addon
                    ? { hostAppDataAction: { chatDataAction: { createMessageAction: { message: body } } } }
                    : body

            switch (reply.kind) {
                case 'replace_card': {
                    const { cardsV2 } = render(reply.card, { mode: 'app' }).body as { cardsV2: unknown }

                    return respond(
                        addon
                            ? {
                                  hostAppDataAction: {
                                      chatDataAction: { updateMessageAction: { message: { cardsV2 } } }
                                  }
                              }
                            : { actionResponse: { type: 'UPDATE_MESSAGE' }, cardsV2 }
                    )
                }
                case 'ephemeral':
                    // Only the person who pressed sees it (BH-05): "you cannot deploy this" and the like.
                    // Without the user's id Chat refuses a private message, and text meant for one person
                    // must not go to the whole space: the press is acknowledged and nothing is shown.
                    if (!/^users\/[^/]+$/.test(context.actor.externalId)) {
                        ctx.log.warn('Dropped a private reply: the Chat event had no user id to show it to', {
                            channel: context.channel,
                            op: 'ephemeral'
                        })
                        return respond({})
                    }

                    return respond(
                        message({
                            ...answer(reply.text, reply.link, reply.locale),
                            privateMessageViewer: { name: context.actor.externalId }
                        })
                    )
                case 'message':
                    return respond(message(answer(reply.text, reply.link, reply.locale)))
                case 'ack':
                    return respond({})
            }
        },

        async health(targets): Promise<HealthCheck[]> {
            const started = ctx.clock.now().getTime()
            const checks: HealthCheck[] = []
            // A passing problem (Google down, rate limited, a timeout) says nothing about the connection: a
            // warning, so `error` is kept for what is wrong with it.
            const fail = (id: string, error: unknown): HealthCheck => ({
                id,
                status: error instanceof ConnectorError && error.options.retryable ? 'warn' : 'fail',
                ...checkFailure(error, id, ctx.log)
            })
            const app = targets.some((target) => target.mode === 'app')
            let account: HealthCheck | undefined

            // The inbound settings matter for presses and replies, which only app mode has.
            if (app) {
                try {
                    config()
                } catch (error) {
                    // A missing or contradicting signer: cards without buttons still post, but presses,
                    // mentions and replies cannot be checked. A warning, since posting alone works.
                    const lead = said('google_chat.check.buttons_broken', {
                        message: 'Buttons and replies will not work:'
                    })

                    checks.push({
                        id: 'registration',
                        status: 'warn',
                        ...led(lead, checkFailure(error, 'registration', ctx.log))
                    })
                }
            }

            // Webhook-only connections need no service account; one that has a key still gets it checked.
            try {
                if (app || (await ctx.secrets.getOptional('SERVICE_ACCOUNT_KEY')) !== undefined) {
                    await client.accessToken({ fresh: true })
                    account = {
                        id: 'service_account',
                        status: 'ok',
                        ...said('google_chat.check.signs_in', { message: 'The service account can sign in.' })
                    }
                }
            } catch (error) {
                account = fail('service_account', error)
            }

            if (account) {
                checks.push(account)
            }

            const late = () => ctx.signal.aborted || ctx.clock.now().getTime() - started >= START_WITHIN_MS

            const checkTarget = async (target: ChannelTarget): Promise<HealthCheck> => {
                // Of these nothing is quoted, and nothing is read or asked.
                const unfit = (sentence: Pick<HealthCheck, 'message' | 'words'>): HealthCheck => ({
                    id: checkOf(target),
                    status: 'fail',
                    ...sentence
                })
                if (holdsUrl(target.address)) {
                    return unfit(
                        target.mode === 'webhook'
                            ? said('google_chat.check.url_webhook_target', {
                                  message:
                                      'A URL is written as the target of a webhook channel, so it gets no cards. Replace it with the name of the secret that holds the webhook URL. The URL is written in the configuration, so replace that webhook in the chat too.'
                              })
                            : said('google_chat.check.url_target', {
                                  message:
                                      'A URL is written as the target of a channel, so it gets no cards. Replace it with the space’s name, such as spaces/AAAA. To post through the webhook instead, set “How it posts” to “Through an incoming webhook” and write the name of the secret that holds its URL. The URL is written in the configuration, so replace that webhook in the chat too.'
                              })
                    )
                }
                if (!takes(target)) {
                    return unfit(
                        target.mode === 'webhook'
                            ? said('google_chat.check.not_a_secret_name', {
                                  message:
                                      'The target of a webhook channel is not the name of a secret; write the name of the secret that holds the webhook URL, such as RELEASE_HOOK_URL.'
                              })
                            : said('google_chat.check.not_a_space', {
                                  message:
                                      'The target of a channel is not a Google Chat space name; use one such as spaces/AAAA.'
                              })
                    )
                }

                if (target.mode === 'webhook') {
                    const id = `webhook:${target.address}`

                    try {
                        const url = await ctx.secrets.getOptional(target.address)

                        return url && isWebhookUrl(url)
                            ? {
                                  id,
                                  status: 'ok',
                                  ...said('google_chat.check.webhook_set', {
                                      message: 'The webhook URL is set.'
                                  })
                              }
                            : {
                                  id,
                                  status: 'fail',
                                  ...said('google_chat.check.not_a_webhook', {
                                      params: { secret: target.address },
                                      message: `The secret ${target.address} does not hold a Google Chat incoming webhook URL. Copy it from the space’s Apps & integrations > Webhooks; it starts with https://chat.googleapis.com/v1/spaces/.`
                                  })
                              }
                    } catch (error) {
                        return fail(id, error)
                    }
                }

                const id = `space:${target.address}`
                const space = { space: target.address }

                if (account?.status !== 'ok') {
                    return {
                        id,
                        // As passing, or not, as what keeps Grant from signing in.
                        status: account?.status ?? 'fail',
                        ...said('google_chat.check.membership_unknown', {
                            params: space,
                            message: `Membership of ${target.address} cannot be checked until the service account signs in.`
                        })
                    }
                }

                // Never asked, so nothing is known against it: no warning.
                if (late()) {
                    return {
                        id,
                        status: 'ok',
                        ...said('google_chat.check.not_reached', {
                            params: space,
                            message: `${target.address} was not checked: Google Chat answered too slowly for this test to reach it.`
                        })
                    }
                }

                try {
                    await client.call('GET', `${CHAT_API}/${target.address}`, {
                        operation: 'google_chat.space',
                        what: target.address
                    })
                    const found = said('google_chat.check.is_in', {
                        params: space,
                        message: `The app is in ${target.address}.`
                    })

                    return { id, status: 'ok', ...found }
                } catch (error) {
                    return fail(id, error)
                }
            }

            // A few at a time, their checks kept in the order of the targets.
            const found: HealthCheck[] = []
            let next = 0
            const work = async () => {
                while (next < targets.length) {
                    const index = next++
                    found[index] = await checkTarget(targets[index] as ChannelTarget)
                }
            }
            await Promise.all(Array.from({ length: CHECKS_AT_ONCE }, work))
            checks.push(...found)

            return checks
        }
    }
}
