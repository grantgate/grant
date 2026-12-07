// SPDX-License-Identifier: Apache-2.0
// UUIDv7 (RFC 9562 §5.7): 48-bit Unix milliseconds, then random bits, so ids sort by creation time (D-21).
// Web Crypto only, so it runs in browsers, Node and Workers.

import type { Clock, IdGenerator } from './ports.ts'

interface WebCrypto {
    getRandomValues<T extends Uint8Array>(array: T): T
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')

export function uuidv7(milliseconds: number, random: Uint8Array): string {
    if (random.length < 10) {
        throw new RangeError('uuidv7 needs 10 random bytes')
    }

    const bytes = new Uint8Array(16)
    let time = Math.floor(milliseconds)

    for (let index = 5; index >= 0; index--) {
        bytes[index] = time % 256
        time = Math.floor(time / 256)
    }

    bytes.set(random.subarray(0, 10), 6)
    bytes[6] = 0x70 | ((bytes[6] as number) & 0x0f) // version 7
    bytes[8] = 0x80 | ((bytes[8] as number) & 0x3f) // RFC 9562 variant

    const text = hex(bytes)
    return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`
}

/** UUIDv7 ids from the clock and Web Crypto randomness. */
export function uuidv7Generator(clock: Clock = { now: () => new Date() }): IdGenerator {
    const { crypto } = globalThis as unknown as { crypto: WebCrypto }

    return { next: () => uuidv7(clock.now().getTime(), crypto.getRandomValues(new Uint8Array(10))) }
}
