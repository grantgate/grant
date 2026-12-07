// SPDX-License-Identifier: Apache-2.0
// Canonical JSON and the document hash stored with each revision (.plan/10 §7.2). Keys are sorted at every
// level and there is no whitespace, so equal documents hash the same on every runtime.

import { utf8 } from './json.ts'

export function canonicalJson(value: unknown): string {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') {
        return JSON.stringify(value)
    }

    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            throw new TypeError('Canonical JSON cannot hold NaN or Infinity')
        }
        return JSON.stringify(value)
    }

    if (Array.isArray(value)) {
        return `[${value.map(canonicalJson).join(',')}]`
    }

    if (typeof value === 'object') {
        const record = value as Record<string, unknown>
        const keys = Object.keys(record)
            .filter((key) => record[key] !== undefined)
            .sort()
        return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
    }

    throw new TypeError(`Canonical JSON cannot hold a ${typeof value}`)
}

interface WebCrypto {
    subtle: { digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer> }
}

/** SHA-256 of the canonical JSON, as lower-case hex. Web Crypto exists in browsers, Node and Workers. */
export async function documentHash(document: unknown): Promise<string> {
    const { crypto } = globalThis as unknown as { crypto: WebCrypto }
    const digest = await crypto.subtle.digest('SHA-256', utf8(canonicalJson(document)))

    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}
