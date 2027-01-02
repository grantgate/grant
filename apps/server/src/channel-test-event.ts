// SPDX-License-Identifier: Apache-2.0
// What is told of a test card, for the audit log.

import { type Channel, targetFault } from '@grantgate/config-model'
import type { TestAnswer } from './channel-test-send.ts'
import type { Caller } from './client-ip.ts'

export type ChannelTestEvent = {
    type: 'channel.tested'
    orgId: string
    projectId: string
    channelId: string
    outcome: TestAnswer['outcome']
    actor: string
    /** Where it went, with `mode` and `target`: of a webhook channel, the name of its secret. */
    connection?: string | undefined
    mode?: 'app' | 'webhook'
    target?: string
} & Caller

/**
 * Where a test card went, for its event. Nothing where it failed: a target that never was a place to post to
 * may be an address somebody pasted, as may one that does not look like the name or the place it should be.
 */
export function wentTo(channel: Channel, outcome: TestAnswer['outcome']) {
    const { connection, target, mode = 'app' } = channel
    const named = targetFault(channel) === undefined

    return outcome === 'failed' || !named ? {} : { connection, mode, target }
}
