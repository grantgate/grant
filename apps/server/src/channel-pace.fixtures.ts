// SPDX-License-Identifier: Apache-2.0
// The pace of chats for a test of delivery, which remembers whose channel each call was asked of: a channel
// that posts to an address of its project is held for that project alone.

import { type ChannelPace, channelPace } from './card-delivery.ts'

export function watchedPace() {
    const real = channelPace()
    /** Each call, as what was asked and the project it was asked for. */
    const asked: [keyof ChannelPace, string][] = []
    const pace: ChannelPace = {
        limited(projectId, ...rest) {
            asked.push(['limited', projectId])
            return real.limited(projectId, ...rest)
        },
        sent(projectId, channel) {
            asked.push(['sent', projectId])
            real.sent(projectId, channel)
        },
        left(projectId, ...rest) {
            asked.push(['left', projectId])
            return real.left(projectId, ...rest)
        }
    }

    return { pace, asked }
}
