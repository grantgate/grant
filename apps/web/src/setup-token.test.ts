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
            storage,
            (url) => replaced.push(url)
        )

        expect(token).toBe('grant_setup_abc')
        expect(replaced).toEqual(['/setup'])
        // Back from the identity provider, the fragment is gone but the token is not.
        expect(takeSetupToken({ hash: '', pathname: '/setup', search: '?code=1' }, storage, () => {})).toBe(
            'grant_setup_abc'
        )
        forgetSetupToken(storage)
        expect(takeSetupToken({ hash: '', pathname: '/setup', search: '' }, storage, () => {})).toBeNull()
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
