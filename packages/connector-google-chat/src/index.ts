// SPDX-License-Identifier: Apache-2.0
// Google Chat connector (.plan/11 §20): a notifier for cards and an inbound handler for button presses,
// mentions and the app joining a space, for a Workspace add-on or a plain Chat app.

import {
    ConnectorError,
    type ConnectorModule,
    checkFailure,
    type HealthCheck,
    SDK_VERSION
} from '@grantgate/connector-sdk'
import { clientEmailOf, parseConfig } from './config.ts'
import { parseChatEvent } from './events.ts'
import { googleChatNotifier } from './notifier.ts'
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
                    help: 'The Service Account Email on the Chat API configuration page, or chat@system.gserviceaccount.com for a Chat app that is not an add-on.',
                    type: 'text',
                    example: 'service-123456789012@gcp-sa-gsuiteaddons.iam.gserviceaccount.com'
                },
                {
                    key: 'registration',
                    label: 'Registration',
                    help: 'Leave empty to tell it from the signer.',
                    type: 'choice',
                    options: ['addon', 'chat_app']
                },
                {
                    key: 'audiences',
                    label: 'Audiences',
                    help: 'A Chat app: its Cloud project number, and only that. An add-on: leave empty for this connection’s endpoint URL.',
                    type: 'list',
                    example: '123456789012'
                },
                {
                    key: 'clientEmail',
                    label: 'Service account email',
                    help: 'Only for a key pasted as PEM: a JSON key names its own.',
                    type: 'text'
                },
                {
                    key: 'userTokenAudiences',
                    label: 'User token audiences',
                    help: 'An add-on’s OAuth client ID, as the Google Cloud console shows it, so that a mention is answered with what is ready. Leave empty not to use the user’s token.',
                    type: 'list'
                }
            ],
            secrets: [
                {
                    name: 'SERVICE_ACCOUNT_KEY',
                    label: 'Service account key',
                    help: 'The JSON key of the service account that posts as the Chat app, or its PEM key. Not needed to post to incoming webhooks only.',
                    multiline: true
                }
            ],
            otherSecrets: {
                help: 'An incoming webhook URL, under the name a channel’s target gives, such as RELEASE_HOOK_URL.'
            },
            setup: { kind: 'form' }
        },
        notifier: {
            platform: 'google_chat',
            modes: ['app', 'webhook'],
            supportsUpdate: true,
            supportsThread: true,
            supportsDm: true,
            supportsEphemeral: true,
            buttonEncoding: 'payload'
        }
    },
    // 11 §5.2: the settings buttons and replies need, then what health checks without a channel (the service
    // account, when there is a key). A connection that only posts to incoming webhooks needs neither, so a
    // missing setting is a warning; its webhook URLs are checked where a channel names them.
    async test(ctx) {
        const settings: HealthCheck = (() => {
            try {
                parseConfig(ctx.connection.config, ctx.hookUrl)

                return {
                    id: 'settings',
                    status: 'ok',
                    message: 'The settings buttons and replies need are complete.'
                }
            } catch (error) {
                return {
                    id: 'settings',
                    status: 'warn',
                    message: `Only incoming webhooks will work, not buttons or replies: ${checkFailure(error, 'settings', ctx.log)}`
                }
            }
        })()
        const found = (await googleChat.create(ctx).notifier?.health?.([])) ?? []
        // Set up for the app (its settings complete), it posts cards to spaces with the service account. The
        // health check reads the key, and says nothing of the service account only when there is none: a
        // second read here could disagree with it, and a failed one would be lost.
        const keyless =
            settings.status === 'ok' && !found.some((check) => check.id === 'service_account')
                ? [
                      {
                          id: 'service_account',
                          status: 'warn' as const,
                          message:
                              'Cards cannot be posted to spaces as the app without SERVICE_ACCOUNT_KEY: paste the JSON key of the service account the Chat app uses. Incoming webhooks still work.'
                      }
                  ]
                : []

        return [settings, ...keyless, ...found]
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
