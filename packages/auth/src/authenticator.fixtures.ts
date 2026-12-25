// SPDX-License-Identifier: Apache-2.0
// A software WebAuthn authenticator for tests: ES256 keys, `none` attestation, user present and verified.
// It builds exactly the bytes a platform authenticator would, so the server's real verification runs.

const b64url = (bytes: Uint8Array) =>
    btoa(String.fromCharCode(...bytes))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')
const fromB64url = (text: string) =>
    Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0))
const utf8 = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text)
const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
    let offset = 0
    for (const part of parts) {
        out.set(part, offset)
        offset += part.length
    }
    return out
}
const sha256 = async (bytes: Uint8Array) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>))

/** The CBOR subset WebAuthn needs: integers, byte and text strings, maps. */
function cbor(value: unknown): Uint8Array {
    const head = (major: number, length: number) =>
        length < 24
            ? new Uint8Array([(major << 5) | length])
            : length < 256
              ? new Uint8Array([(major << 5) | 24, length])
              : new Uint8Array([(major << 5) | 25, length >> 8, length & 0xff])

    if (typeof value === 'number') {
        return value >= 0 ? head(0, value) : head(1, -1 - value)
    }
    if (value instanceof Uint8Array) {
        return concat(head(2, value.length), value)
    }
    if (typeof value === 'string') {
        const bytes = utf8(value)
        return concat(head(3, bytes.length), bytes)
    }
    if (value instanceof Map) {
        return concat(head(5, value.size), ...[...value].flatMap(([key, item]) => [cbor(key), cbor(item)]))
    }
    throw new TypeError('unsupported CBOR value')
}

/** ECDSA signatures from Web Crypto are r‖s; WebAuthn wants ASN.1 DER. */
function derSignature(raw: Uint8Array) {
    const integer = (bytes: Uint8Array) => {
        let start = 0
        while (start < bytes.length - 1 && bytes[start] === 0) start++
        let body = bytes.subarray(start)
        if ((body[0] as number) & 0x80) body = concat(new Uint8Array([0]), body)
        return concat(new Uint8Array([0x02, body.length]), body)
    }
    const sequence = concat(integer(raw.subarray(0, 32)), integer(raw.subarray(32)))
    return concat(new Uint8Array([0x30, sequence.length]), sequence)
}

interface Credential {
    id: Uint8Array
    keys: { publicKey: CryptoKey; privateKey: CryptoKey }
    userHandle: string
    counter: number
}

export interface SoftwareAuthenticator {
    /** Answers `navigator.credentials.create()` for the options the server generated. */
    register(
        options: { challenge: string; rp: { id?: string }; user: { id: string } },
        origin: string,
        as?: { userVerified?: boolean }
    ): Promise<unknown>
    /** Answers `navigator.credentials.get()`. */
    authenticate(
        options: { challenge: string; rpId?: string },
        origin: string,
        as?: { userVerified?: boolean }
    ): Promise<unknown>
}

/** `counter` is the signature counter the first sign-in reports (minus one); real authenticators vary. */
export function createAuthenticator({ counter = 0 }: { counter?: number } = {}): SoftwareAuthenticator {
    const credentials: Credential[] = []
    const FLAGS = { up: 0x01, uv: 0x04, at: 0x40 }

    return {
        async register(options, origin, { userVerified = true } = {}) {
            const rpId = options.rp.id ?? new URL(origin).hostname
            const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
                'sign',
                'verify'
            ])) as { publicKey: CryptoKey; privateKey: CryptoKey }
            const jwk = await crypto.subtle.exportKey('jwk', keys.publicKey)
            const credential = {
                id: crypto.getRandomValues(new Uint8Array(32)),
                keys,
                userHandle: options.user.id,
                counter
            }
            credentials.push(credential)

            const cose = cbor(
                new Map<number, unknown>([
                    [1, 2],
                    [3, -7],
                    [-1, 1],
                    [-2, fromB64url(jwk.x as string)],
                    [-3, fromB64url(jwk.y as string)]
                ])
            )
            const authData = concat(
                await sha256(utf8(rpId)),
                new Uint8Array([FLAGS.up | (userVerified ? FLAGS.uv : 0) | FLAGS.at, 0, 0, 0, 0]),
                new Uint8Array(16),
                new Uint8Array([0, credential.id.length]),
                credential.id,
                cose
            )
            const clientDataJSON = utf8(
                JSON.stringify({
                    type: 'webauthn.create',
                    challenge: options.challenge,
                    origin,
                    crossOrigin: false
                })
            )
            const attestationObject = cbor(
                new Map<string, unknown>([
                    ['fmt', 'none'],
                    ['attStmt', new Map()],
                    ['authData', authData]
                ])
            )

            return {
                id: b64url(credential.id),
                rawId: b64url(credential.id),
                type: 'public-key',
                authenticatorAttachment: 'platform',
                clientExtensionResults: {},
                response: {
                    clientDataJSON: b64url(clientDataJSON),
                    attestationObject: b64url(attestationObject),
                    transports: ['internal']
                }
            }
        },

        async authenticate(options, origin, { userVerified = true } = {}) {
            const credential = credentials[0]
            if (!credential) {
                throw new Error('no passkey registered')
            }
            const rpId = options.rpId ?? new URL(origin).hostname
            credential.counter += 1
            const counter = credential.counter
            const authData = concat(
                await sha256(utf8(rpId)),
                new Uint8Array([
                    FLAGS.up | (userVerified ? FLAGS.uv : 0),
                    (counter >>> 24) & 0xff,
                    (counter >>> 16) & 0xff,
                    (counter >>> 8) & 0xff,
                    counter & 0xff
                ])
            )
            const clientDataJSON = utf8(
                JSON.stringify({
                    type: 'webauthn.get',
                    challenge: options.challenge,
                    origin,
                    crossOrigin: false
                })
            )
            const signed = concat(authData, await sha256(clientDataJSON))
            const raw = new Uint8Array(
                await crypto.subtle.sign(
                    { name: 'ECDSA', hash: 'SHA-256' },
                    credential.keys.privateKey,
                    signed
                )
            )

            return {
                id: b64url(credential.id),
                rawId: b64url(credential.id),
                type: 'public-key',
                authenticatorAttachment: 'platform',
                clientExtensionResults: {},
                response: {
                    clientDataJSON: b64url(clientDataJSON),
                    authenticatorData: b64url(authData),
                    signature: b64url(derSignature(raw)),
                    userHandle: credential.userHandle
                }
            }
        }
    }
}
