// SPDX-License-Identifier: Apache-2.0
// Envelope encryption of secrets (.plan/13 §8, 10 §6.2), with the `env` key provider: each version of a
// secret gets its own random data key (DEK), which seals the value with AES-256-GCM, bound by its additional
// data to the organization, the secret and the version, so a sealed value moved to another row does not
// open. The DEK is kept wrapped by the key-encryption key (KEK), a GRANT_MASTER_KEY: the first key wraps,
// every key unwraps what it wrapped (D-13.2). Plaintext is never logged, cached or put in an error.

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { GrantError } from './error-text.ts'
import { deriveSubkey } from './keys.ts'

/** What the database keeps of one version of a secret. */
export interface SealedSecret {
    /** `v1.<nonce>.<ciphertext and tag>`, base64url. */
    ciphertext: string
    /** `v1.<nonce>.<wrapped DEK and tag>`, base64url. */
    wrappedDek: string
    /** Which KEK wrapped the DEK: the first 16 hex digits of its SHA-256. */
    kekId: string
    /**
     * The first 8 hex digits of an HMAC of the organization, the secret and the value: tells a change of
     * this secret without showing the value, and cannot be compared with another secret's (D-13.17).
     */
    fingerprint: string
}

/** A version as stored, with where it belongs, to tell whether a value sent again is the one it holds. */
export interface PreviousSecret {
    slot: SecretSlot
    sealed: SealedSecret
}

/** Where a sealed value belongs: it opens only there. */
export interface SecretSlot {
    orgId: string
    secretId: string
    version: number
    /** Set for a project's value (`project:…`), which must not open under any other project or connection. */
    scope?: string
}

export interface SecretVault {
    /** The KEK that wraps: the first GRANT_MASTER_KEY. */
    readonly activeKekId: string
    /** Whether a KEK of this id is configured, so what it wrapped can be opened. */
    canOpen(kekId: string): boolean
    seal(slot: SecretSlot, plaintext: string): SealedSecret
    /**
     * Whether the stored version holds this value, so writing it again changes nothing. One that cannot be
     * opened (its key is gone, or it was tampered with) does not: the value is written as a new version.
     */
    holds(previous: PreviousSecret, plaintext: string): boolean
    /** Throws when the value was not sealed for this slot, or its KEK is not configured. */
    open(slot: SecretSlot, sealed: Pick<SealedSecret, 'ciphertext' | 'wrappedDek' | 'kekId'>): string
}

/** A KEK the configuration does not hold: what it wrapped cannot be opened (13 §8.4, fail closed). */
export class KekMissingError extends GrantError {
    readonly code = 'KEK_MISSING'
    readonly kekId: string

    constructor(kekId: string) {
        super(
            `No GRANT_MASTER_KEY has id ${kekId}, which wrapped stored secrets. Add the key it was (after the active one, comma separated) and restart.`
        )
        this.kekId = kekId
    }
}

const VERSION = 'v1'

const pack = (nonce: Buffer, sealed: Buffer) =>
    `${VERSION}.${nonce.toString('base64url')}.${sealed.toString('base64url')}`

function unpack(text: string): { nonce: Buffer; sealed: Buffer } {
    const [version, nonce, sealed] = text.split('.')

    if (version !== VERSION || !nonce || !sealed) {
        throw new GrantError('A sealed secret is not in the v1 format.')
    }

    return { nonce: Buffer.from(nonce, 'base64url'), sealed: Buffer.from(sealed, 'base64url') }
}

function encrypt(key: Buffer, plaintext: Buffer, aad: string) {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, nonce)

    cipher.setAAD(Buffer.from(aad, 'utf8'))

    const sealed = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])

    return pack(nonce, sealed)
}

function decrypt(key: Buffer, text: string, aad: string) {
    const { nonce, sealed } = unpack(text)

    if (nonce.length !== 12 || sealed.length < 16) {
        throw new GrantError('A sealed secret is cut short.')
    }

    const decipher = createDecipheriv('aes-256-gcm', key, nonce)

    decipher.setAAD(Buffer.from(aad, 'utf8'))
    decipher.setAuthTag(sealed.subarray(sealed.length - 16))

    try {
        return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()])
    } catch (error) {
        // The usual sign of a damaged or misplaced row: said apart from a database that cannot be read.
        throw new GrantError('A sealed secret failed its integrity check.', { cause: error })
    }
}

const kekIdOf = (kek: Buffer) => createHash('sha256').update(kek).digest('hex').slice(0, 16)

/** The vault for GRANT_MASTER_KEY's keys (base64 of 32 bytes each), the first one active. */
export function createSecretVault(masterKeys: readonly string[]): SecretVault {
    const keks = new Map(
        masterKeys.map((key) => {
            const kek = Buffer.from(key, 'base64')

            return [kekIdOf(kek), kek] as const
        })
    )
    const [activeKekId] = keks.keys()
    const fingerprintKey = Buffer.from(deriveSubkey(masterKeys, 'secret-fp'), 'base64url')

    if (!activeKekId) {
        throw new GrantError('GRANT_MASTER_KEY has no key to seal secrets with.')
    }

    const dataAad = ({ orgId, secretId, version, scope }: SecretSlot) =>
        `grant:${VERSION}:${orgId}:${secretId}:${version}${scope ? `:${scope}` : ''}`
    const kekAad = (kekId: string, secretId: string) => `grant:kek:${kekId}:${secretId}`

    const vault: SecretVault = {
        activeKekId,
        canOpen: (kekId) => keks.has(kekId),
        holds(previous, plaintext) {
            try {
                return (
                    keks.has(previous.sealed.kekId) &&
                    vault.open(previous.slot, previous.sealed) === plaintext
                )
            } catch {
                return false
            }
        },
        seal(slot, plaintext) {
            const dek = randomBytes(32)

            try {
                return {
                    ciphertext: encrypt(dek, Buffer.from(plaintext, 'utf8'), dataAad(slot)),
                    wrappedDek: encrypt(
                        keks.get(activeKekId) as Buffer,
                        dek,
                        kekAad(activeKekId, slot.secretId)
                    ),
                    kekId: activeKekId,
                    fingerprint: createHmac('sha256', fingerprintKey)
                        .update(`grant:fp:${slot.orgId}:${slot.secretId}:`, 'utf8')
                        .update(plaintext, 'utf8')
                        .digest('hex')
                        .slice(0, 8)
                }
            } finally {
                dek.fill(0)
            }
        },
        open(slot, sealed) {
            const kek = keks.get(sealed.kekId)

            if (!kek) {
                throw new KekMissingError(sealed.kekId)
            }

            const dek = decrypt(kek, sealed.wrappedDek, kekAad(sealed.kekId, slot.secretId))

            try {
                return decrypt(dek, sealed.ciphertext, dataAad(slot)).toString('utf8')
            } finally {
                dek.fill(0)
            }
        }
    }

    return vault
}

/**
 * The keys that sealed stored secrets but are not configured (13 §8.4): the server refuses to start while
 * any is missing, instead of failing later on the first secret it cannot open.
 */
export async function missingKeks(
    store: { secretKekIds(): Promise<string[]> },
    vault: Pick<SecretVault, 'canOpen'>
): Promise<string[]> {
    return (await store.secretKekIds()).filter((kekId) => !vault.canOpen(kekId))
}
