// SPDX-License-Identifier: Apache-2.0
// Google Chat connector (.plan/11 §20): a notifier for cards and an inbound handler for button presses,
// mentions and the app joining a space, for a Workspace add-on or a plain Chat app.

import { type ConnectorModule, SDK_VERSION } from '@grantgate/connector-sdk'
import { parseConfig } from './config.ts'
import { parseChatEvent } from './events.ts'
import { googleChatNotifier } from './notifier.ts'
import { verifyChatRequest } from './verify.ts'

export {
    CHAT_SYSTEM_SIGNER,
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
        // Read once per connection; a bad setting fails each call with its fix, not the whole server.
        const config = () => parseConfig(ctx.connection.config, ctx.hookUrl)

        return {
            notifier: lazyNotifier(() => googleChatNotifier(ctx, config())),
            inbound: {
                verify: (request) => verifyChatRequest(ctx, config(), request),
                parse: (request, verified) => parseChatEvent(ctx, request, verified.deliveryId)
            }
        }
    }
}

/** The notifier, built on first use so an invalid connection throws from the call that uses it. */
function lazyNotifier(
    build: () => ReturnType<typeof googleChatNotifier>
): ReturnType<typeof googleChatNotifier> {
    let notifier: ReturnType<typeof googleChatNotifier> | undefined
    const get = () => {
        notifier ??= build()
        return notifier
    }

    return {
        render: (card, options) => get().render(card, options),
        post: (target, message, options) => get().post(target, message, options),
        update: (ref, message) =>
            (get().update as NonNullable<ReturnType<typeof googleChatNotifier>['update']>)(ref, message),
        sendDm: (user, message) =>
            (get().sendDm as NonNullable<ReturnType<typeof googleChatNotifier>['sendDm']>)(user, message),
        reply: (reply, context) => get().reply(reply, context),
        health: (targets) =>
            (get().health as NonNullable<ReturnType<typeof googleChatNotifier>['health']>)(targets)
    }
}

export const manifest = googleChat.manifest
