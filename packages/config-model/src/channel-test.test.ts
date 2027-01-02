// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { channelTestStanding } from './channel-test.ts'

const channel = { id: 'releases', kind: 'google_chat', connection: 'c', target: 'spaces/APP' }
const document = (guarded: boolean, channels: object[] = [channel]) => ({
    environments: [{ id: 'staging', protected: guarded }],
    channels
})
const standing = (tested: unknown, published: unknown) => channelTestStanding(tested, published, 'releases')

describe('how a channel stands for a test card', () => {
    it('is open where neither configuration protects an environment, published or not', () => {
        const moved = document(false, [{ ...channel, target: 'spaces/OTHER' }])

        expect(standing(moved, document(false))).toBe('open')
        expect(standing(moved, undefined)).toBe('open')
    })

    it.each([
        ['the draft', true, false],
        ['the published one', false, true]
    ])('asks for the published place while %s protects one', (_, draft, live) => {
        expect(standing(document(draft), document(live))).toBe('as_published')
        const moved = document(draft, [{ ...channel, target: 'spaces/OTHER' }])
        expect(standing(moved, document(live))).toBe('publish_first')
    })

    it.each([
        ['connection', 'other'],
        ['kind', 'slack'],
        ['mode', 'webhook'],
        ['target', 'spaces/OTHER'],
        ['id', 'fresh']
    ])('is to be published first after a change of its %s', (name, value) => {
        const changed = { ...channel, [name]: value }

        expect(channelTestStanding(document(true, [changed]), document(true), changed.id)).toBe(
            'publish_first'
        )
    })

    it('reads a mode left out as the app, and other changes as none', () => {
        const same = { ...channel, mode: 'app', name: 'Renamed', locale: 'th' }

        expect(standing(document(true, [same]), document(true))).toBe('as_published')
    })

    it('is to be published first where nothing is published', () => {
        expect(standing(document(true), undefined)).toBe('publish_first')
        expect(standing(document(true), 'unreadable')).toBe('publish_first')
    })
})
