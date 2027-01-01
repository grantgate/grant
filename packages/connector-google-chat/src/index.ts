// SPDX-License-Identifier: Apache-2.0
// Google Chat connector (.plan/11 §20): a notifier for cards and an inbound handler for button presses,
// mentions and the app joining a space, for a Workspace add-on or a plain Chat app.

import {
    ConnectorError,
    type ConnectorModule,
    checkFailure,
    type HealthCheck,
    helpSaid,
    SDK_VERSION,
    said
} from '@grantgate/connector-sdk'
import { ChatClient } from './client.ts'
import { clientEmailOf, type GoogleChatConfig, parseConfig } from './config.ts'
import { parseChatEvent } from './events.ts'
import { audienceCheck, inTurn, led, MAX_TARGETS, spacesCheck, targetsOf, withChannels } from './health.ts'
import { googleChatNotifier, isWebhookUrl, WEBHOOK_FROM } from './notifier.ts'
import { verifyChatRequest } from './verify.ts'

export {
    CHAT_SYSTEM_SIGNER,
    clientEmailOf,
    detectRegistration,
    type GoogleChatConfig,
    parseConfig,
    type Registration
} from './config.ts'
export { buttonPayload } from './events.ts'

export const googleChat: ConnectorModule = {
    manifest: {
        id: 'google_chat',
        version: '0.0.0',
        displayName: 'Google Chat',
        capabilities: ['notifier', 'inbound'],
        sdkVersion: SDK_VERSION,
        // 11 §20.2; a connection that only posts to incoming webhooks needs none of the app settings (D-11.25).
        connection: {
            fields: [
                {
                    key: 'signer',
                    label: 'Signer',
                    ...helpSaid(
                        said('connection_help.google_chat.signer', {
                            message:
                                'The Service Account Email on the Chat API configuration page, or chat@system.gserviceaccount.com for a Chat app that is not an add-on.'
                        })
                    ),
                    type: 'text',
                    example: 'service-123456789012@gcp-sa-gsuiteaddons.iam.gserviceaccount.com'
                },
                {
                    key: 'registration',
                    label: 'Registration',
                    ...helpSaid(
                        said('connection_help.google_chat.registration', {
                            message: 'Leave empty to tell it from the signer.'
                        })
                    ),
                    type: 'choice',
                    options: ['addon', 'chat_app']
                },
                {
                    key: 'audiences',
                    label: 'Audiences',
                    ...helpSaid(
                        said('connection_help.google_chat.audiences', {
                            message:
                                'A Chat app: its Cloud project number, and only that. An add-on: leave empty for this connection’s endpoint URL.'
                        })
                    ),
                    type: 'list',
                    example: '123456789012'
                },
                {
                    key: 'clientEmail',
                    label: 'Service account email',
                    ...helpSaid(
                        said('connection_help.google_chat.client_email', {
                            message: 'Only for a key pasted as PEM: a JSON key names its own.'
                        })
                    ),
                    type: 'text'
                },
                {
                    key: 'userTokenAudiences',
                    label: 'User token audiences',
                    ...helpSaid(
                        said('connection_help.google_chat.user_token_audiences', {
                            message:
                                'An add-on’s OAuth client ID, as the Google Cloud console shows it, so that a mention is answered with what is ready. Leave empty not to use the user’s token.'
                        })
                    ),
                    type: 'list'
                }
            ],
            secrets: [
                {
                    name: 'SERVICE_ACCOUNT_KEY',
                    label: 'Service account key',
                    ...helpSaid(
                        said('connection_help.google_chat.service_account_key', {
                            message:
                                'The JSON key of the service account that posts as the Chat app, or its PEM key. Not needed to post to incoming webhooks only.'
                        })
                    ),
                    multiline: true
                }
            ],
            otherSecrets: helpSaid(
                said('connection_help.google_chat.other_secrets', {
                    message:
                        'An incoming webhook URL, under the name a channel’s target gives, such as RELEASE_HOOK_URL.'
                })
            ),
            endpoint: helpSaid(
                said('connection_help.google_chat.endpoint', {
                    message: 'A connection that only posts to incoming webhooks does not need it.'
                })
            ),
            setup: { kind: 'form' }
        },
        notifier: {
            platform: 'google_chat',
            modes: ['app', 'webhook'],
            supportsUpdate: true,
            supportsThread: true,
            supportsDm: true,
            supportsEphemeral: true,
            buttonEncoding: 'payload',
            webhookSecret: { isAddress: isWebhookUrl, ...WEBHOOK_FROM }
        }
    },
    // 11 §5.2 and §20.10: the settings buttons and replies need and the audience Chat must send, the service
    // account, the spaces the app is in, and each space and webhook the projects' channels send to. A
    // connection that only posts to incoming webhooks needs neither settings nor a key, so a missing setting is
    // a warning.
    async test(ctx, uses) {
        let parsed: GoogleChatConfig | undefined
        const settings: HealthCheck = (() => {
            try {
                parsed = parseConfig(ctx.connection.config, ctx.hookUrl)

                return {
                    id: 'settings',
                    status: 'ok',
                    ...said('google_chat.check.settings_complete', {
                        message: 'The settings buttons and replies need are complete.'
                    })
                }
            } catch (error) {
                const lead = said('google_chat.check.webhooks_only', {
                    message: 'Only incoming webhooks will work, not buttons or replies:'
                })

                return {
                    id: 'settings',
                    status: 'warn',
                    ...led(lead, checkFailure(error, 'settings', ctx.log))
                }
            }
        })()
        const targets = targetsOf(uses)
        const checked = inTurn(targets, ctx.clock.now())
        // `registration` is what `settings` says already.
        const found = ((await googleChat.create(ctx).notifier?.health?.(checked)) ?? []).filter(
            ({ id }) => id !== 'registration'
        )
        const account = found.filter(({ id }) => id === 'service_account')
        // Set up for the app (its settings complete), it posts cards to spaces with the service account. The
        // health check reads the key, and says nothing of the service account only when there is none: a
        // second read here could disagree with it, and a failed one would be lost.
        const keyless: HealthCheck[] =
            settings.status === 'ok' && account.length === 0
                ? [
                      {
                          id: 'service_account',
                          status: 'warn',
                          ...said('google_chat.check.no_key', {
                              message:
                                  'Cards cannot be posted to spaces as the app without SERVICE_ACCOUNT_KEY: paste the JSON key of the service account the Chat app uses. Incoming webhooks still work.'
                          })
                      }
                  ]
                : []
        const spaces = account.some(({ status }) => status === 'ok')
            ? [await spacesCheck(ctx, new ChatClient(ctx, clientEmailOf(ctx.connection.config)))]
            : []
        const channelsRead = uses?.read ?? uses?.channels.length ?? 0
        // Reaching a limit says nothing wrong of the connection.
        const limits = [
            ...(targets.length > checked.length
                ? [
                      said('google_chat.check.targets_left', {
                          params: { checked: checked.length, all: targets.length, max: MAX_TARGETS },
                          message: `${checked.length} of the ${targets.length} spaces and webhooks that channels send to were checked: a test checks at most ${MAX_TARGETS}, and later ones take the rest.`
                      })
                  ]
                : []),
            ...(uses?.more
                ? [
                      said('google_chat.check.channels_unread', {
                          params: { read: channelsRead },
                          message: `Channels after the first ${channelsRead} were not read, so where they send is not checked.`
                      })
                  ]
                : [])
        ]
        const unchecked: HealthCheck[] =
            limits.length > 0
                ? [
                      {
                          id: 'channels',
                          status: 'ok',
                          message: limits.map((each) => each.message).join(' '),
                          words: { message: limits.map((each) => each.words) }
                      }
                  ]
                : []

        return [
            settings,
            ...(parsed ? [audienceCheck(parsed, ctx.hookUrl)] : []),
            ...keyless,
            ...account,
            ...spaces,
            ...withChannels(
                found.filter(({ id }) => id !== 'service_account'),
                checked
            ),
            ...unchecked
        ]
    },
    create(ctx) {
        // Read on use: a bad setting fails the call that needs it, with its fix, not the whole connection.
        const config = () => parseConfig(ctx.connection.config, ctx.hookUrl)

        return {
            notifier: googleChatNotifier(ctx, config, clientEmailOf(ctx.connection.config)),
            inbound: {
                async verify(request) {
                    let settings: ReturnType<typeof parseConfig>

                    try {
                        settings = config()
                    } catch (error) {
                        // Nothing can be checked without the signer: the fix is on Grant's side.
                        if (!(error instanceof ConnectorError)) throw error
                        ctx.log.warn('Cannot check Google Chat requests: the connection is not set up', {
                            error: error.message,
                            hint: error.options.hint
                        })
                        return { ok: false, reason: 'missing_secret' }
                    }

                    return verifyChatRequest(ctx, settings, request)
                },
                async parse(request, verified) {
                    return parseChatEvent(ctx, config(), request, verified.deliveryId)
                }
            }
        }
    }
}

export const manifest = googleChat.manifest
