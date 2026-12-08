// SPDX-License-Identifier: Apache-2.0
import { beforeAll, describe, expect, it } from 'vitest'
import {
    base64Encode,
    base64UrlDecode,
    hmacSha256,
    normalizePrivateKey,
    readPrivateKey,
    signJwtRs256,
    timingSafeEqual,
    toHex
} from './crypto.ts'
import { ConnectorError } from './errors.ts'
import { type FakeGitHub, fakeGitHub } from './testing/index.ts'

let github: FakeGitHub

beforeAll(async () => {
    github = await fakeGitHub()
})

async function verifies(token: string, pem: string): Promise<boolean> {
    const [header, claims, signature] = token.split('.') as [string, string, string]
    const body = pem.replace(/-----[A-Z ]+-----|\s/g, '')
    const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0))
    const privateKey = await crypto.subtle.importKey(
        'pkcs8',
        der,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        true,
        ['sign']
    )
    const jwk = await crypto.subtle.exportKey('jwk', privateKey)
    const publicKey = await crypto.subtle.importKey(
        'jwk',
        { kty: jwk.kty, n: jwk.n, e: jwk.e } as JsonWebKey,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify']
    )

    return crypto.subtle.verify(
        'RSASSA-PKCS1-v1_5',
        publicKey,
        base64UrlDecode(signature) as Uint8Array<ArrayBuffer>,
        new TextEncoder().encode(`${header}.${claims}`)
    )
}

describe('normalizePrivateKey', () => {
    it('keeps PKCS#8 and wraps PKCS#1 into the same PKCS#8 key', () => {
        const fromPkcs8 = normalizePrivateKey(github.privateKeyPem, 'PRIVATE_KEY')
        const fromPkcs1 = normalizePrivateKey(github.privateKeyPkcs1Pem, 'PRIVATE_KEY')

        expect(fromPkcs8).toBe(github.privateKeyPem)
        expect(fromPkcs1).toBe(github.privateKeyPem)
        expect(fromPkcs1).toMatch(/^-----BEGIN PRIVATE KEY-----\n/)
    })

    it('reads escaped newlines, service-account JSON and base64 of either', () => {
        const escaped = github.privateKeyPkcs1Pem.replace(/\n/g, '\\n')
        const json = JSON.stringify({ type: 'service_account', private_key: github.privateKeyPkcs1Pem })

        for (const raw of [
            escaped,
            `  ${github.privateKeyPem}\n\n`,
            json,
            base64Encode(new TextEncoder().encode(github.privateKeyPkcs1Pem)),
            base64Encode(new TextEncoder().encode(json))
        ]) {
            expect(normalizePrivateKey(raw, 'PRIVATE_KEY')).toBe(github.privateKeyPem)
        }
    })

    it('reads the account of a JSON key, also through base64', () => {
        const json = JSON.stringify({
            client_email: 'poster@acme.iam.gserviceaccount.com',
            private_key: github.privateKeyPem
        })

        for (const raw of [json, base64Encode(new TextEncoder().encode(json))]) {
            expect(readPrivateKey(raw, 'KEY')).toEqual({
                pem: github.privateKeyPem,
                clientEmail: 'poster@acme.iam.gserviceaccount.com'
            })
        }

        expect(readPrivateKey(github.privateKeyPem, 'KEY')).toEqual({ pem: github.privateKeyPem })
    })

    it.each([
        ['garbage', 'not a key at all', 'is not a PEM private key'],
        ['public key', '-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----', 'is a "PUBLIC KEY"'],
        [
            'encrypted PKCS#8',
            '-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIB\n-----END ENCRYPTED PRIVATE KEY-----',
            'passphrase'
        ],
        [
            'encrypted PKCS#1',
            '-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES\n\nMIIB\n-----END RSA PRIVATE KEY-----',
            'passphrase'
        ],
        ['JSON without key', '{"type":"service_account"}', 'without a "private_key"'],
        ['broken JSON', '{"private_key":', 'not valid JSON'],
        ['damaged body', '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----', 'damaged']
    ])('refuses %s with a message that names the secret only', (_, raw, reason) => {
        let error: unknown

        try {
            normalizePrivateKey(raw, 'PRIVATE_KEY')
        } catch (caught) {
            error = caught
        }

        expect(error).toBeInstanceOf(ConnectorError)
        expect((error as ConnectorError).message).toMatch(/^PRIVATE_KEY /)
        expect((error as ConnectorError).message).toContain(reason)
        expect((error as ConnectorError).message).not.toContain('MIIB')
        expect((error as ConnectorError).options.sentToProvider).toBe('no')
    })
})

describe('signJwtRs256', () => {
    it('signs a JWT that verifies with the key, and alg cannot be overridden', async () => {
        const token = await signJwtRs256({ iss: 'Iv1.x', iat: 1, exp: 2 }, github.privateKeyPem, {
            alg: 'none',
            kid: 'k1'
        })
        const [header, claims] = token.split('.') as [string, string]

        expect(JSON.parse(new TextDecoder().decode(base64UrlDecode(header)))).toEqual({
            typ: 'JWT',
            alg: 'RS256',
            kid: 'k1'
        })
        expect(JSON.parse(new TextDecoder().decode(base64UrlDecode(claims)))).toEqual({
            iss: 'Iv1.x',
            iat: 1,
            exp: 2
        })
        expect(await verifies(token, github.privateKeyPem)).toBe(true)
        expect(await verifies(`${token.slice(0, -4)}AAAA`, github.privateKeyPem)).toBe(false)
    })

    it('fails with auth_failed, without the key, when the key cannot be loaded', async () => {
        const broken = '-----BEGIN PRIVATE KEY-----\nMIIBAAAA\n-----END PRIVATE KEY-----\n'

        await expect(signJwtRs256({}, broken)).rejects.toMatchObject({
            code: 'auth_failed',
            message: expect.not.stringContaining('MIIB')
        })
        // A failed import is not cached: the valid key still works afterwards.
        await expect(signJwtRs256({}, github.privateKeyPem)).resolves.toMatch(/\./)
    })
})

describe('hmacSha256 and timingSafeEqual', () => {
    it('matches the RFC 4231 test vector', async () => {
        const key = new Uint8Array(20).fill(0x0b)

        expect(toHex(await hmacSha256(key, 'Hi There'))).toBe(
            'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7'
        )
    })

    it('compares bytes', () => {
        expect(timingSafeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true)
        expect(timingSafeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false)
        expect(timingSafeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(false)
    })
})
