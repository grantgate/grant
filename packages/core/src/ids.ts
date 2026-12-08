// SPDX-License-Identifier: Apache-2.0
// UUIDv7 (RFC 9562 §5.7): 48-bit Unix milliseconds, a 12-bit sequence, then random bits, so ids sort by
// creation time (D-21) even when many are made in one millisecond. Web Crypto only: browsers, Node, Workers.

import type { Clock, IdGenerator } from './ports.ts'

interface WebCrypto {
    getRandomValues<T extends Uint8Array>(array: T): T
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')

/** One UUIDv7 from a timestamp, a 12-bit sequence (`rand_a`) and at least 8 random bytes (`rand_b`). */
export function uuidv7(milliseconds: number, sequence: number, random: Uint8Array): string {
    if (random.length < 8) {
        throw new RangeError('uuidv7 needs 8 random bytes')
    }

    const bytes = new Uint8Array(16)
    let time = Math.floor(milliseconds)

    for (let index = 5; index >= 0; index--) {
        bytes[index] = time % 256
        time = Math.floor(time / 256)
    }

    bytes[6] = 0x70 | ((sequence >> 8) & 0x0f) // version 7 + high bits of the sequence
    bytes[7] = sequence & 0xff
    bytes.set(random.subarray(0, 8), 8)
    bytes[8] = 0x80 | ((bytes[8] as number) & 0x3f) // RFC 9562 variant

    const text = hex(bytes)
    return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`
}

/**
 * Monotonic UUIDv7 ids (RFC 9562 §6.2, method 1): within one millisecond the 12-bit sequence counts up from a
 * random start; when it runs out, or the clock goes back, the timestamp moves forward by one instead.
 */
export function uuidv7Generator(clock: Clock = { now: () => new Date() }): IdGenerator {
    const { crypto } = globalThis as unknown as { crypto: WebCrypto }
    let last = Number.NEGATIVE_INFINITY
    let sequence = 0

    const seed = () =>
        crypto.getRandomValues(new Uint8Array(2)).reduce((value, byte) => (value << 8) | byte, 0) & 0x7ff

    return {
        next() {
            const now = clock.now().getTime()

            if (now > last) {
                last = now
                sequence = seed()
            } else if (sequence < 0xfff) {
                sequence += 1
            } else {
                last += 1
                sequence = seed()
            }

            return uuidv7(last, sequence, crypto.getRandomValues(new Uint8Array(8)))
        }
    }
}
