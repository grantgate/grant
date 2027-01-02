// SPDX-License-Identifier: Apache-2.0

import { targetIssues } from '@grantgate/config-model'
import { googleChat } from '@grantgate/connector-google-chat'
import { createTestContext } from '@grantgate/connector-sdk/testing'
import { describe, it } from 'vitest'
import { unreachable } from './channel-test-sentences.ts'
import { expectAdviceTaken } from './target-advice.fixtures.ts'

const URL_ = 'https://chat.googleapis.com/v1/spaces/AAA/messages?key=k-31&token=t-31'

describe('what a Google Chat channel with a URL as its target is told to write', () => {
    it.each(['app', 'webhook', undefined] as const)('is taken in %s mode', async (mode) => {
        const channel = {
            id: 'releases',
            kind: 'google_chat' as const,
            target: URL_,
            locale: 'en' as const,
            ...(mode && { mode })
        }
        // A channel that names no mode is read as the app's.
        const sent = { mode: mode ?? 'app', address: URL_ }
        const notifier = googleChat.create(createTestContext()).notifier
        const refused = await notifier?.post(sent, { body: {}, warnings: [], buttons: [] }).catch((e) => e)
        const checks = await notifier?.health?.([sent])

        for (const sentence of [
            targetIssues({ channels: [channel] })[0]?.message,
            unreachable(channel, { ok: false, why: 'url' }).detail,
            refused.options.hint,
            checks?.at(-1)?.message
        ]) {
            expectAdviceTaken(sentence, mode)
        }
    })
})
