// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: a placeholder of an imported configuration
import { describe, expect, it } from 'vitest'
import { changed, defaultWritten, heldOf, newChannel, targetProblem } from './channel-edits.ts'

const channel = {
    id: 'releases',
    name: 'Releases',
    kind: 'google_chat',
    connection: 'c',
    target: 'spaces/A'
}

describe('a target that nothing could be posted to', () => {
    const held = heldOf(channel)

    it('is told apart by how the channel posts', () => {
        expect(targetProblem(held)).toBeUndefined()
        expect(targetProblem({ ...held, target: '  ' })).toBe('give')
        expect(targetProblem({ ...held, target: 'releases room' })).toBe('space')
        expect(targetProblem({ ...held, mode: 'webhook', target: 'RELEASE_HOOK_URL' })).toBeUndefined()
        expect(targetProblem({ ...held, mode: 'webhook', target: 'spaces/A' })).toBe('secret')
        expect(targetProblem({ ...held, mode: 'webhook', target: 'https://chat.example/x?key=1' })).toBe(
            'url'
        )
        // Another kind's address is not judged here.
        expect(targetProblem({ ...held, kind: 'slack', target: 'C0123' })).toBeUndefined()
    })

    it('lets a placeholder stand, as import fills it in', () => {
        expect(targetProblem({ ...held, target: '${CHANNEL_RELEASES_TARGET}' })).toBeUndefined()
        expect(targetProblem({ ...held, mode: 'webhook', target: '${HOOK}' })).toBeUndefined()
    })
})

describe('what is written of a channel', () => {
    const opened = heldOf(channel)

    it('is only what was changed, over what stands there now', () => {
        // Someone else moved it to another space while the form was open.
        const now = { ...channel, target: 'spaces/B', kind: 'google_chat', extra: 1 }

        expect(changed(now, opened, { ...opened, name: ' Ship room ' }, undefined)).toEqual({
            ...now,
            name: 'Ship room'
        })
    })

    it('leaves out what holds by itself, unless what is published writes it', () => {
        const written = { ...channel, mode: 'webhook', locale: 'th', timezone: 'Asia/Bangkok' }
        const was = heldOf(written)
        const back = { ...was, mode: 'app' as const, locale: 'en', timezone: '' }

        expect(changed(written, was, back, undefined)).toEqual(channel)
        expect(changed(written, was, back, { ...channel, mode: 'app', locale: 'en' })).toEqual({
            ...channel,
            mode: 'app',
            locale: 'en'
        })
    })

    it('writes of a new channel nothing that holds by itself', () => {
        const held = {
            ...heldOf(undefined),
            name: 'Releases',
            connection: 'c',
            kind: 'google_chat',
            target: 'spaces/A'
        }

        expect(newChannel(held, [])).toEqual({ ...channel })
        expect(newChannel({ ...held, mode: 'webhook', locale: 'th', timezone: 'UTC' }, [channel])).toEqual({
            ...channel,
            id: 'releases-2',
            mode: 'webhook',
            locale: 'th',
            timezone: 'UTC'
        })
    })

    it('writes a default of none as published writes it', () => {
        expect(defaultWritten('releases', {})).toBe('releases')
        expect(defaultWritten('', { project: {} })).toBeUndefined()
        expect(defaultWritten('', { project: { defaultChannel: null } })).toBeNull()
    })
})
