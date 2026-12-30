// SPDX-License-Identifier: Apache-2.0
import { beforeAll, describe, expect, it } from 'vitest'
import {
    base64Encode,
    base64UrlDecode,
    base64UrlEncode,
    decodeJwt,
    hmacSha256,
    normalizePrivateKey as normalized,
    readPrivateKey as read,
    signJwtRs256 as signed,
    timingSafeEqual,
    toHex,
    verifyRs256
} from './crypto.ts'
import { ConnectorError } from './errors.ts'
import { type FakeGitHub, fakeGitHub } from './testing/index.ts'
import { told } from './told.fixtures.ts'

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

const [normalizePrivateKey, readPrivateKey, signJwtRs256] = [told(normalized), told(read), told(signed)]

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

describe('decodeJwt', () => {
    const part = (value: unknown) => base64UrlEncode(JSON.stringify(value))

    it('splits a compact JWS into header, claims and the signed input', () => {
        const token = `${part({ alg: 'RS256', kid: 'k1' })}.${part({ sub: '1' })}.${base64UrlEncode('sig')}`

        expect(decodeJwt(token)).toEqual({
            header: { alg: 'RS256', kid: 'k1' },
            claims: { sub: '1' },
            signingInput: token.split('.').slice(0, 2).join('.'),
            signature: new TextEncoder().encode('sig')
        })
    })

    it.each([
        ['two segments', `${part({})}.${part({})}`],
        ['four segments', `${part({})}.${part({})}.a.b`],
        ['an empty segment', `${part({})}..${base64UrlEncode('s')}`],
        ['characters outside base64url', `${part({})}.${part({})}.a+b/`],
        ['a header that is not JSON', `${base64UrlEncode('nope')}.${part({})}.${base64UrlEncode('s')}`],
        ['a header that is an array', `${part([1])}.${part({})}.${base64UrlEncode('s')}`],
        ['claims that are a string', `${part({})}.${part('x')}.${base64UrlEncode('s')}`],
        ['claims that are null', `${part({})}.${part(null)}.${base64UrlEncode('s')}`]
    ])('refuses %s', (_, token) => {
        expect(decodeJwt(token)).toBeUndefined()
    })
})

describe('verifyRs256', () => {
    let keys: CryptoKeyPair
    let jwk: JsonWebKey
    let signature: Uint8Array

    beforeAll(async () => {
        keys = (await crypto.subtle.generateKey(
            {
                name: 'RSASSA-PKCS1-v1_5',
                modulusLength: 2048,
                publicExponent: new Uint8Array([1, 0, 1]),
                hash: 'SHA-256'
            },
            true,
            ['sign', 'verify']
        )) as CryptoKeyPair
        const { n, e } = await crypto.subtle.exportKey('jwk', keys.publicKey)

        jwk = { kty: 'RSA', n, e }
        signature = new Uint8Array(
            await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode('a.b'))
        )
    })

    it('accepts the signature of the matching key, with or without use and alg', async () => {
        expect(await verifyRs256(jwk, 'a.b', signature)).toBe(true)
        expect(await verifyRs256({ ...jwk, use: 'sig', alg: 'RS256' }, 'a.b', signature)).toBe(true)
    })

    it('refuses other data and a damaged signature', async () => {
        const damaged = signature.slice()

        damaged[0] = (damaged[0] ?? 0) ^ 1
        expect(await verifyRs256(jwk, 'a.c', signature)).toBe(false)
        expect(await verifyRs256(jwk, 'a.b', damaged)).toBe(false)
    })

    it.each([
        ['an EC key', { kty: 'EC' }],
        ['an encryption key', { use: 'enc' }],
        ['another algorithm', { alg: 'RS512' }],
        ['a key without its modulus', { n: undefined }],
        ['a key without its exponent', { e: undefined }]
    ])('refuses %s', async (_, change) => {
        expect(await verifyRs256({ ...jwk, ...change } as JsonWebKey, 'a.b', signature)).toBe(false)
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
