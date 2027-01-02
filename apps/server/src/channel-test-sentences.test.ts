// SPDX-License-Identifier: Apache-2.0

import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { unreachable } from './channel-test-sentences.ts'

const channel = { id: 'releases', kind: 'google_chat' as const, target: 'spaces/APP', locale: 'en' as const }

describe('why a channel cannot get a test card', () => {
    it.each([
        { why: 'url' as const },
        { why: 'secret' as const },
        { why: 'space' as const },
        { why: 'no_connection' as const },
        { why: 'connection_gone' as const },
        { why: 'connection_off' as const },
        { why: 'not_allowed' as const },
        { why: 'cannot_post' as const, kind: 'http' },
        { why: 'other_platform' as const, platform: 'slack' }
    ])('names the channel and what is wrong: $why', (reached) => {
        const text = unreachable(channel, { ok: false, ...reached })

        expect(text.words.id).toBe(`channel_test.${reached.why}`)
        expect(text.detail).toContain('releases')
        expect(untold(text)).toEqual([])
    })

    it.each(['slack', 'teams', 'discord', 'email', 'webhook'] as const)(
        'tells a %s channel with a URL of no space',
        (kind) => {
            const text = unreachable({ ...channel, kind }, { ok: false, why: 'url' })

            expect(text.words.id).toBe('channel_test.url_other')
            expect(text.detail).not.toContain('space')
            expect(untold(text)).toEqual([])
        }
    )

    it('quotes no URL written as the target', () => {
        const url = 'https://chat.googleapis.com/v1/spaces/A/messages?key=k-31&token=t-31'
        const text = unreachable({ ...channel, target: url }, { ok: false, why: 'url' })

        expect(JSON.stringify(text)).not.toMatch(/k-31|t-31|chat\.googleapis/)
    })
})
