// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { holdsAddress } from './target.ts'

describe('a target that holds an address', () => {
    it.each([
        'https://chat.googleapis.com/v1/spaces/AAAA/messages?key=k&token=t',
        'chat.googleapis.com/v1/spaces/AAAA/messages?key=k',
        'spaces/AAAA/messages&token=t',
        'token=t',
        'http://example.com'
    ])('is one with a scheme or a part of a query: %s', (target) => {
        expect(holdsAddress(target)).toBe(true)
    })

    it.each([
        'spaces/AAAA',
        'spaces/AA_b-2',
        'RELEASE_HOOK_URL',
        '#releases',
        'C0123456',
        'team@acme.test',
        ''
    ])('is not a name or a place: %s', (target) => {
        expect(holdsAddress(target)).toBe(false)
    })
})
