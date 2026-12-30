// SPDX-License-Identifier: Apache-2.0
// Crypto helpers for connectors, on Web Crypto only so they run on Node and Workers alike (.plan/11 §6).
// The PEM normalizer wraps PKCS#1 in PKCS#8 itself, so users never have to run openssl (D-11.3).

import { said, type Words } from '@grantgate/words'
import { ConnectorError } from './errors.ts'
import type { ConnectorCrypto } from './types.ts'

const encoder = new TextEncoder()

const bytes = (value: Uint8Array | string) => (typeof value === 'string' ? encoder.encode(value) : value)

export function base64Encode(data: Uint8Array): string {
    let binary = ''

    for (let i = 0; i < data.length; i += 0x8000) {
        binary += String.fromCharCode(...data.subarray(i, i + 0x8000))
    }

    return btoa(binary)
}

export function base64Decode(text: string): Uint8Array {
    const binary = atob(text.replace(/\s+/g, ''))
    const out = new Uint8Array(binary.length)

    for (let i = 0; i < binary.length; i++) {
        out[i] = binary.charCodeAt(i)
    }

    return out
}

export const base64UrlEncode = (data: Uint8Array | string) =>
    base64Encode(bytes(data)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

export function base64UrlDecode(text: string): Uint8Array {
    const base64 = text.replace(/-/g, '+').replace(/_/g, '/')

    return base64Decode(base64 + '='.repeat((4 - (base64.length % 4)) % 4))
}

export const toHex = (data: Uint8Array) => Array.from(data, (b) => b.toString(16).padStart(2, '0')).join('')

export function fromHex(hex: string): Uint8Array | undefined {
    if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) {
        return undefined
    }

    const out = new Uint8Array(hex.length / 2)

    for (let i = 0; i < out.length; i++) {
        out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    }

    return out
}

/** Compares in time that depends only on the length, which is not secret. */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) {
        return false
    }

    let diff = 0

    for (let i = 0; i < a.length; i++) {
        diff |= (a[i] as number) ^ (b[i] as number)
    }

    return diff === 0
}

export async function hmacSha256(key: Uint8Array | string, data: Uint8Array | string): Promise<Uint8Array> {
    const cryptoKey = await crypto.subtle.importKey(
        'raw',
        bytes(key) as Uint8Array<ArrayBuffer>,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    )

    return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, bytes(data) as Uint8Array<ArrayBuffer>))
}

export async function sha256(data: Uint8Array | string): Promise<Uint8Array> {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes(data) as Uint8Array<ArrayBuffer>))
}

// ── PEM ───────────────────────────────────────────────────────────────────────────────────────────────

function derLength(length: number): number[] {
    if (length < 0x80) {
        return [length]
    }

    const out: number[] = []

    for (let rest = length; rest > 0; rest >>= 8) {
        out.unshift(rest & 0xff)
    }

    return [0x80 | out.length, ...out]
}

const der = (tag: number, content: Uint8Array) =>
    new Uint8Array([tag, ...derLength(content.length), ...content])

/** AlgorithmIdentifier for rsaEncryption (1.2.840.113549.1.1.1) with NULL parameters. */
const RSA_ALGORITHM = new Uint8Array([
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00
])

/** PrivateKeyInfo { version 0, rsaEncryption, OCTET STRING { RSAPrivateKey } } (RFC 5208). */
export function wrapPkcs1(pkcs1: Uint8Array): Uint8Array {
    return der(0x30, new Uint8Array([0x02, 0x01, 0x00, ...RSA_ALGORITHM, ...der(0x04, pkcs1)]))
}

export function toPem(label: string, data: Uint8Array): string {
    const lines = base64Encode(data).match(/.{1,64}/g) ?? []

    return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`
}

const PEM = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/

const PASTE = 'Paste the whole .pem file, from "-----BEGIN" to "-----END", as the provider gave it.'

/** A key that cannot be read, said with the name of its secret and never with anything of its value. */
function unreadable({
    message,
    hint,
    words
}: {
    message: string
    hint: string
    words: Words
}): ConnectorError {
    return new ConnectorError('invalid_request', message, {
        retryable: false,
        sentToProvider: 'no',
        hint,
        words
    })
}

/** The secret's name, and what is wrong with it. */
const bad = (
    id: 'crypto.bad_json' | 'crypto.no_key_field' | 'crypto.not_pem' | 'crypto.encrypted' | 'crypto.damaged',
    name: string,
    reason: string
) => unreadable(said(id, { params: { name }, message: `${name} ${reason}`, hint: PASTE }))

/**
 * Accepts a PEM key (PKCS#1 or PKCS#8), the same with literal `\n` escapes, a service-account JSON with a
 * `private_key` field, or base64 of any of those, and returns PKCS#8 PEM. Errors name the secret, never
 * its value.
 */
export function normalizePrivateKey(raw: string, name: string): string {
    return readPrivateKey(raw, name).pem
}

/**
 * The same, plus the `client_email` of a service-account JSON key wherever it was found (base64 of the
 * JSON too), so a connector reads the key's account through the same decoding as the key itself.
 */
export function readPrivateKey(raw: string, name: string): { pem: string; clientEmail?: string } {
    let text = raw.trim()
    let clientEmail: string | undefined

    for (let depth = 0; depth < 3; depth++) {
        if (text.startsWith('{')) {
            let parsed: unknown

            try {
                parsed = JSON.parse(text)
            } catch {
                throw bad('crypto.bad_json', name, 'looks like JSON but is not valid JSON.')
            }

            const { private_key: key, client_email: email } = parsed as {
                private_key?: unknown
                client_email?: unknown
            }

            if (typeof email === 'string' && email !== '') {
                clientEmail = email
            }

            if (typeof key !== 'string') {
                throw bad('crypto.no_key_field', name, 'is JSON without a "private_key" field.')
            }

            text = key.trim()
        }

        text = text.replace(/\\r/g, '').replace(/\\n/g, '\n')

        if (text.includes('-----BEGIN')) {
            break
        }

        // base64 of a PEM file or of a JSON key, as some secret stores require.
        try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(base64Decode(text)).trim()
        } catch {
            throw bad('crypto.not_pem', name, 'is not a PEM private key.')
        }
    }

    const match = PEM.exec(text)

    if (!match) {
        throw bad('crypto.not_pem', name, 'is not a PEM private key.')
    }

    const [, label, body = ''] = match

    if (label === 'ENCRYPTED PRIVATE KEY' || /Proc-Type:\s*4,ENCRYPTED/.test(body)) {
        throw bad('crypto.encrypted', name, 'is encrypted with a passphrase. Export it without a passphrase.')
    }

    if (label !== 'RSA PRIVATE KEY' && label !== 'PRIVATE KEY') {
        const params = { name, label: String(label) }
        const message = `${name} is a "${label}", not a private key.`

        throw unreadable(said('crypto.not_private_key', { params, message, hint: PASTE }))
    }

    let data: Uint8Array

    try {
        data = base64Decode(body)
    } catch {
        throw bad('crypto.damaged', name, 'has a damaged PEM body.')
    }

    if (data[0] !== 0x30) {
        throw bad('crypto.damaged', name, 'has a damaged PEM body.')
    }

    return {
        pem: toPem('PRIVATE KEY', label === 'RSA PRIVATE KEY' ? wrapPkcs1(data) : data),
        ...(clientEmail && { clientEmail })
    }
}

// ── JWT ───────────────────────────────────────────────────────────────────────────────────────────────

const keyCache = new Map<string, Promise<CryptoKey>>()
const KEY_CACHE_SIZE = 32

function importSigningKey(pkcs8Pem: string): Promise<CryptoKey> {
    let key = keyCache.get(pkcs8Pem)

    if (!key) {
        const match = PEM.exec(pkcs8Pem)

        key = crypto.subtle.importKey(
            'pkcs8',
            base64Decode(match?.[2] ?? '') as Uint8Array<ArrayBuffer>,
            { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
            false,
            ['sign']
        )
        // A key that fails to import is not cached, so a fixed secret is picked up on the next call.
        key.catch(() => keyCache.delete(pkcs8Pem))

        if (keyCache.size >= KEY_CACHE_SIZE) {
            keyCache.delete(keyCache.keys().next().value as string)
        }

        keyCache.set(pkcs8Pem, key)
    }

    return key
}

export async function signJwtRs256(
    claims: Record<string, unknown>,
    pkcs8Pem: string,
    header: Record<string, unknown> = {}
): Promise<string> {
    let key: CryptoKey

    try {
        key = await importSigningKey(pkcs8Pem)
    } catch {
        const { message, hint, words } = said('crypto.not_rsa', {
            message: 'The private key could not be loaded as an RSA key.',
            hint: 'Paste the private key again from the provider’s settings page.'
        })

        throw new ConnectorError('auth_failed', message, {
            retryable: false,
            sentToProvider: 'no',
            hint,
            words
        })
    }

    const input = `${base64UrlEncode(JSON.stringify({ typ: 'JWT', ...header, alg: 'RS256' }))}.${base64UrlEncode(
        JSON.stringify(claims)
    )}`
    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(input))

    return `${input}.${base64UrlEncode(new Uint8Array(signature))}`
}

export interface DecodedJwt {
    header: Record<string, unknown>
    claims: Record<string, unknown>
    /** `header.payload`, the bytes the signature covers. */
    signingInput: string
    signature: Uint8Array
}

/** A compact JWS split and decoded, without checking anything; undefined when it is not one. */
export function decodeJwt(token: string): DecodedJwt | undefined {
    const parts = token.split('.')

    if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) {
        return undefined
    }

    try {
        const [header, claims, signature] = parts as [string, string, string]
        const parse = (part: string) => JSON.parse(new TextDecoder().decode(base64UrlDecode(part))) as unknown
        const h = parse(header)
        const c = parse(claims)

        if (
            !h ||
            typeof h !== 'object' ||
            Array.isArray(h) ||
            !c ||
            typeof c !== 'object' ||
            Array.isArray(c)
        ) {
            return undefined
        }

        return {
            header: h as Record<string, unknown>,
            claims: c as Record<string, unknown>,
            signingInput: `${header}.${claims}`,
            signature: base64UrlDecode(signature)
        }
    } catch {
        return undefined
    }
}

/** Checks an RS256 signature with a public JWK; false for any key that is not an RSA signing key. */
export async function verifyRs256(jwk: JsonWebKey, data: string, signature: Uint8Array): Promise<boolean> {
    if (
        jwk.kty !== 'RSA' ||
        (jwk.use !== undefined && jwk.use !== 'sig') ||
        (jwk.alg ?? 'RS256') !== 'RS256'
    ) {
        return false
    }

    try {
        const key = await crypto.subtle.importKey(
            'jwk',
            { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
            { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
            false,
            ['verify']
        )

        return await crypto.subtle.verify(
            'RSASSA-PKCS1-v1_5',
            key,
            signature as Uint8Array<ArrayBuffer>,
            encoder.encode(data)
        )
    } catch {
        return false
    }
}

export const connectorCrypto: ConnectorCrypto = {
    normalizePrivateKey,
    readPrivateKey,
    signJwtRs256,
    hmacSha256,
    timingSafeEqual
}
