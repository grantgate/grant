// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { forgetSetupToken, slugify, takeSetupToken } from './setup-token.ts'

function memory() {
    const items = new Map<string, string>()

    return {
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => {
            items.set(key, value)
        },
        removeItem: (key: string) => {
            items.delete(key)
        }
    }
}

describe('takeSetupToken', () => {
    it('keeps the token from the fragment for this tab and removes it from the address bar', () => {
        const storage = memory()
        const replaced: string[] = []
        const token = takeSetupToken(
            { hash: '#token=grant_setup_abc', pathname: '/setup', search: '' },
            () => storage,
            (url) => replaced.push(url)
        )

        expect(token).toEqual({ token: 'grant_setup_abc', kept: true })
        expect(replaced).toEqual(['/setup'])
        // Back from the identity provider, the fragment is gone but the token is not.
        expect(
            takeSetupToken(
                { hash: '', pathname: '/setup', search: '?code=1' },
                () => storage,
                () => {}
            )
        ).toEqual({ token: 'grant_setup_abc', kept: true })
        forgetSetupToken(() => storage)
        expect(
            takeSetupToken(
                { hash: '', pathname: '/setup', search: '' },
                () => storage,
                () => {}
            )
        ).toEqual({ token: null, kept: true })
    })

    it('keeps the token in memory and says so when the browser denies storage', () => {
        const denied = () => {
            throw new DOMException('denied', 'SecurityError')
        }
        const replaced: string[] = []
        const token = takeSetupToken(
            { hash: '#token=grant_setup_abc', pathname: '/setup', search: '' },
            denied,
            (url) => replaced.push(url)
        )

        expect(token).toEqual({ token: 'grant_setup_abc', kept: false })
        expect(replaced).toEqual(['/setup'])
        expect(() => forgetSetupToken(denied)).not.toThrow()
    })
})

describe('slugify', () => {
    it.each([
        ['Acme Platform', 'acme-platform'],
        ['  Café & Co. ', 'cafe-co'],
        ['บริษัท', ''],
        ['a'.repeat(47) + ' b', 'a'.repeat(47)]
    ])('%s → %s', (name, slug) => {
        expect(slugify(name)).toBe(slug)
    })
})
