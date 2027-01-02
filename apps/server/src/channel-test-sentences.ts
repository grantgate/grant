// SPDX-License-Identifier: Apache-2.0
// The sentences a test card is refused with before anything is sent.

import { type Channel, postsToWebhook } from '@grantgate/config-model'
import { said } from '@grantgate/words'
import type { Reached } from './card-delivery.ts'

export const tooMany = (max: number) =>
    said('rate_limited.channel_tests', {
        params: { max },
        title: 'Too many test cards',
        detail: `You can send up to ${max} test cards per minute. Wait a minute, then send this one again.`
    })

export const archived = (project: string) =>
    said('project.archived.channel_test', {
        params: { project },
        title: 'Project archived',
        detail: `Project ${project} is archived, so nothing is sent to its channels. Restore it first.`
    })

export const noChannel = (channel: string) =>
    said('channel_test.no_channel', {
        params: { channel },
        title: 'Channel not found',
        detail: `There is no channel ${channel} in what is saved of this project. Save the channel, then send the test.`
    })

export const unpublished = (channel: string) =>
    said('channel_test.unpublished', {
        params: { channel },
        title: 'Publish the channel first',
        detail: `This project has a protected environment, and channel ${channel} does not post where the published configuration has it post. Publish it, then send the test.`
    })

export const running = (channel: string) =>
    said('channel_test.running', {
        params: { channel },
        title: 'A test is being sent',
        detail: `A test card is being sent to channel ${channel}. Wait for it, then look in the chat.`
    })

export const held = (seconds: number) =>
    said('channel_test.held', {
        params: { seconds },
        title: 'The chat asked to slow down',
        detail: `This channel is not sent anything for another ${seconds} seconds. Send the test after that.`
    })

/** Why the channel cannot get any card as it is, in words for who configures it. */
export function unreachable(
    channel: Channel,
    reached: Exclude<Extract<Reached, { ok: false }>, { why: 'held' }>
) {
    const { id, kind } = channel
    const title = 'This channel cannot get cards'

    switch (reached.why) {
        case 'url':
            // A channel that posts as the Chat app, as one without a `mode` does, is told of a space.
            return kind === 'google_chat' && !postsToWebhook(channel)
                ? said('channel_test.url', {
                      params: { channel: id },
                      title,
                      detail: `Channel ${id} has a URL written as its target, so nothing is sent to it. Replace it with the space’s name, such as spaces/AAAA. To post through the webhook instead, set “How it posts” to “Through an incoming webhook” and write the name of the secret that holds its URL. The URL is written in the configuration, so replace that webhook in the chat too.`
                  })
                : said('channel_test.url_other', {
                      params: { channel: id },
                      title,
                      detail: `Channel ${id} has a URL written as its target, so nothing is sent to it. Replace it with where the channel posts, without a URL: through a webhook, the name of the secret that holds it. The URL is written in the configuration, so replace that webhook in the chat too.`
                  })
        case 'secret':
            return said('channel_test.secret', {
                params: { channel: id },
                title,
                detail: `The target of channel ${id} is not the name of a secret. Write the name of the secret that holds the webhook URL, such as RELEASE_HOOK_URL.`
            })
        case 'space':
            return said('channel_test.space', {
                params: { channel: id },
                title,
                detail: `The target of channel ${id} is not a Google Chat space name. Write one such as spaces/AAAA.`
            })
        case 'no_connection':
            return said('channel_test.no_connection', {
                params: { channel: id },
                title,
                detail: `Channel ${id} has no connection. Choose one for it.`
            })
        case 'connection_gone':
            return said('channel_test.connection_gone', {
                params: { channel: id },
                title,
                detail: `The connection of channel ${id} is gone. Choose another one for it.`
            })
        case 'connection_off':
            return said('channel_test.connection_off', {
                params: { channel: id },
                title,
                detail: `The connection of channel ${id} is turned off. Turn it on, or choose another one for the channel.`
            })
        case 'not_allowed':
            return said('channel_test.not_allowed', {
                params: { channel: id },
                title,
                detail: `This project may not use the connection of channel ${id}. Choose another one for it, or ask an owner or admin of the organization to allow the project.`
            })
        case 'cannot_post':
            return said('channel_test.cannot_post', {
                params: { channel: id },
                title,
                detail: `The connection of channel ${id} cannot post cards. Choose a chat connection for it.`
            })
        case 'other_platform':
            return said('channel_test.other_platform', {
                params: { channel: id, kind, platform: reached.platform },
                title,
                detail: `Channel ${id} is a ${kind} channel, but its connection posts to ${reached.platform}. Choose a ${kind} connection for it.`
            })
    }
}
