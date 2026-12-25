// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { deriveSubkey, deriveSubkeys } from './keys.ts'

const key = (byte: number) => Buffer.alloc(32, byte).toString('base64')

describe('deriveSubkey', () => {
    it('derives the same 32 bytes from the active key, whatever the decrypt-only keys are', () => {
        const subkey = deriveSubkey([key(1)], 'auth')

        expect(subkey).toMatch(/^[A-Za-z0-9_-]{43}$/)
        expect(deriveSubkey([key(1), key(2)], 'auth')).toBe(subkey)
        expect(deriveSubkey([key(2), key(1)], 'auth')).not.toBe(subkey)
        expect(subkey).not.toBe(Buffer.alloc(32, 1).toString('base64url'))
    })
})

describe('deriveSubkeys', () => {
    // What was signed before a rotation is checked with the key that is now only kept to decrypt.
    it('derives one subkey for every configured key, the active one first', () => {
        expect(deriveSubkeys([key(1), key(2)], 'link')).toEqual([
            deriveSubkey([key(1)], 'link'),
            deriveSubkey([key(2)], 'link')
        ])
        expect(deriveSubkey([key(1)], 'link')).not.toBe(deriveSubkey([key(1)], 'auth'))
        expect(() => deriveSubkeys([], 'link')).toThrow('GRANT_MASTER_KEY')
    })
})
