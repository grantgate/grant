// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { wentTo } from './channel-test-event.ts'

const channel = (mode: 'app' | 'webhook', target: string) => ({
    id: 'releases',
    kind: 'google_chat' as const,
    connection: 'c',
    mode,
    target,
    locale: 'en' as const
})

describe('where a test card went, as its event keeps it', () => {
    it.each(['sent', 'unknown'] as const)('is the secret’s name or the space when %s', (outcome) => {
        expect(wentTo(channel('webhook', 'ROOM_HOOK'), outcome)).toEqual({
            connection: 'c',
            mode: 'webhook',
            target: 'ROOM_HOOK'
        })
        expect(wentTo(channel('app', 'spaces/APP'), outcome)).toMatchObject({ target: 'spaces/APP' })
    })

    it('is nothing when it failed, or where the target looks like an address', () => {
        const url = 'https://chat.googleapis.com/v1/spaces/A/messages?key=k&token=t'

        expect(wentTo(channel('webhook', 'ROOM_HOOK'), 'failed')).toEqual({})
        expect(wentTo(channel('webhook', url), 'unknown')).toEqual({})
        expect(wentTo(channel('app', url), 'unknown')).toEqual({})
        expect(wentTo(channel('app', 'spaces/A&token=t'), 'unknown')).toEqual({})
    })
})
