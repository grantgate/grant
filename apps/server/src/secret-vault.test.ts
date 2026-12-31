// SPDX-License-Identifier: Apache-2.0
// Envelope encryption of secrets (13 §8): sealed for one place, opened only there, with any configured KEK.

import { describe, expect, it } from 'vitest'
import { createSecretVault, KekMissingError, missingKeks } from './secret-vault.ts'

const key = (byte: number) => Buffer.alloc(32, byte).toString('base64')
const slot = { orgId: 'org-1', secretId: 'sec-1', version: 1 }

describe('the secret vault', () => {
    it('opens what it sealed, and shows nothing of the value in what it keeps', () => {
        const vault = createSecretVault([key(1)])
        const sealed = vault.seal(slot, 'ghp_s3cret-value')

        expect(vault.open(slot, sealed)).toBe('ghp_s3cret-value')
        expect(sealed.kekId).toBe(vault.activeKekId)
        expect(sealed.kekId).toMatch(/^[0-9a-f]{16}$/)
        expect(sealed.ciphertext).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/)
        expect(JSON.stringify(sealed)).not.toContain('s3cret')

        // A new data key and nonce each time: the same value never seals the same way twice.
        const again = vault.seal(slot, 'ghp_s3cret-value')
        expect(again.ciphertext).not.toBe(sealed.ciphertext)
        expect(again.wrappedDek).not.toBe(sealed.wrappedDek)
        // The fingerprint tells the same value from another, without showing it.
        expect(again.fingerprint).toBe(sealed.fingerprint)
        expect(vault.seal(slot, 'another').fingerprint).not.toBe(sealed.fingerprint)
        expect(sealed.fingerprint).toMatch(/^[0-9a-f]{8}$/)
    })

    it('opens a value only where it was sealed', () => {
        const vault = createSecretVault([key(1)])
        const sealed = vault.seal(slot, 'value')

        for (const elsewhere of [
            { ...slot, orgId: 'org-2' },
            { ...slot, secretId: 'sec-2' },
            { ...slot, version: 2 }
        ]) {
            expect(() => vault.open(elsewhere, sealed)).toThrow()
        }

        // Another secret's wrapped key, or a changed byte, does not open either.
        const other = vault.seal({ ...slot, secretId: 'sec-2' }, 'value')
        expect(() => vault.open(slot, { ...sealed, wrappedDek: other.wrappedDek })).toThrow()

        const [version, nonce, body] = sealed.ciphertext.split('.') as [string, string, string]
        const flipped = `${version}.${nonce}.${body[0] === 'A' ? 'B' : 'A'}${body.slice(1)}`
        expect(() => vault.open(slot, { ...sealed, ciphertext: flipped })).toThrow()
        expect(() => vault.open(slot, { ...sealed, ciphertext: 'plain' })).toThrow('v1 format')
    })

    it('opens a value sealed for a scope only under that scope', () => {
        const vault = createSecretVault([key(1)])
        const scoped = { ...slot, scope: 'project:p-1:connection:c-1' }
        const sealed = vault.seal(scoped, 'value')

        expect(vault.open(scoped, sealed)).toBe('value')
        expect(vault.holds({ slot: scoped, sealed }, 'value')).toBe(true)

        // Moved to another project or connection, or to where a connection's own secrets are.
        for (const scope of ['project:p-2:connection:c-1', 'project:p-1:connection:c-2', undefined]) {
            expect(() => vault.open({ ...slot, scope }, sealed)).toThrow('integrity check')
        }

        // And a value sealed without a scope does not open as a project's.
        expect(() => vault.open(scoped, vault.seal(slot, 'value'))).toThrow('integrity check')
    })

    it('opens with a decrypt-only key while keys rotate, and says which key is missing', () => {
        const old = createSecretVault([key(1)])
        const sealed = old.seal(slot, 'value')
        const rotating = createSecretVault([key(2), key(1)])

        expect(rotating.activeKekId).not.toBe(old.activeKekId)
        expect(rotating.canOpen(old.activeKekId)).toBe(true)
        expect(rotating.open(slot, sealed)).toBe('value')
        expect(rotating.seal(slot, 'value').kekId).toBe(rotating.activeKekId)

        const rotated = createSecretVault([key(2)])
        expect(rotated.canOpen(old.activeKekId)).toBe(false)
        expect(() => rotated.open(slot, sealed)).toThrow(KekMissingError)
        expect(() => rotated.open(slot, sealed)).toThrow(`No GRANT_MASTER_KEY has id ${old.activeKekId}`)
    })

    it('names the keys that sealed stored secrets but are no longer configured', async () => {
        const old = createSecretVault([key(1)])
        const current = createSecretVault([key(2)])
        const store = { secretKekIds: async () => [old.activeKekId, current.activeKekId] }

        expect(await missingKeks(store, current)).toEqual([old.activeKekId])
        expect(await missingKeks(store, createSecretVault([key(2), key(1)]))).toEqual([])
        expect(await missingKeks({ secretKekIds: async () => [] }, current)).toEqual([])
    })

    it('gives equal values different fingerprints in another secret or organization', () => {
        const vault = createSecretVault([key(1)])
        const fingerprint = (orgId: string, secretId: string) =>
            vault.seal({ orgId, secretId, version: 1 }, 'hunter2').fingerprint

        expect(fingerprint('org-1', 'sec-1')).toBe(fingerprint('org-1', 'sec-1'))
        expect(fingerprint('org-1', 'sec-2')).not.toBe(fingerprint('org-1', 'sec-1'))
        expect(fingerprint('org-2', 'sec-1')).not.toBe(fingerprint('org-1', 'sec-1'))
    })

    it('tells whether a stored version holds a value, also after the key rotated, and never throws', () => {
        const sealed = createSecretVault([key(1)]).seal(slot, 'same')
        const rotated = createSecretVault([key(2), key(1)])

        expect(rotated.holds({ slot, sealed }, 'same')).toBe(true)
        expect(rotated.holds({ slot, sealed }, 'changed')).toBe(false)
        // Its key gone, or moved to another slot, it holds nothing that can be told: written as new.
        expect(createSecretVault([key(2)]).holds({ slot, sealed }, 'same')).toBe(false)
        expect(rotated.holds({ slot: { ...slot, version: 2 }, sealed }, 'same')).toBe(false)
    })
})
