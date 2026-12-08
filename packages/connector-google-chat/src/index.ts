// SPDX-License-Identifier: Apache-2.0
// Google Chat connector (.plan/11 §20): a notifier for cards and an inbound handler for button presses,
// mentions and the app joining a space, for a Workspace add-on or a plain Chat app.

import { type ConnectorModule, SDK_VERSION } from '@grantgate/connector-sdk'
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
    create(ctx) {
        // Read on use: a bad setting fails the call that needs it, with its fix, not the whole connection.
        const config = () => parseConfig(ctx.connection.config, ctx.hookUrl)

        return {
            notifier: googleChatNotifier(ctx, config, clientEmailOf(ctx.connection.config)),
            inbound: {
                verify: (request) => verifyChatRequest(ctx, config(), request),
                parse: (request, verified) => parseChatEvent(ctx, config(), request, verified.deliveryId)
            }
        }
    }
}

export const manifest = googleChat.manifest
