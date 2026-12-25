// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { cardLink, cardValue } from './card-values.ts'

const TOKEN = `ghp_${'a'.repeat(36)}`

describe('a link on a card', () => {
    it('is carried as it was given when nothing secret is in it', () => {
        for (const url of [
            'https://ci.example.com/runs/1',
            'http://ci.internal:8080/runs/1?by=a@b.example#log',
            'https://ci.example.com/@acme/web',
            // A browser reads this `\` as `/`, so what follows is a path, not a host.
            'https://ci.example.com\\@other.example/'
        ]) {
            expect(cardLink(url), url).toBe(url)
        }
    })

    it('is withheld with a user name or a password before the host, however that is written', () => {
        for (const url of [
            'https://user@ci.example.com/',
            'https://user:pw@ci.example.com/',
            'https://:pw@ci.example.com/',
            'https:///user:pw@ci.example.com',
            'https://\\user:pw@ci.example.com',
            'https:\\\\user:pw@ci.example.com',
            'https:user:pw@ci.example.com',
            '  https://user:pw@ci.example.com',
            'ssh://git@git.example.com/acme/web'
        ]) {
            expect(cardLink(url), url).toBeNull()
        }
    })

    it('is withheld with a credential anywhere, or when it is no address', () => {
        for (const url of [
            `https://ci.example.com/runs/1?token=${TOKEN}`,
            'https://[broken',
            '/runs/1',
            'the build log',
            ''
        ]) {
            expect(cardLink(url), url).toBeNull()
        }

        expect(cardLink(null)).toBeNull()
    })
})

describe('an announced value on a card', () => {
    it('keeps what holds no credential', () => {
        for (const value of [
            'ghcr.io/acme/web:1.4.2',
            'https://docs.example.com/notes',
            'Ask a@b.example: see https://docs.example.com/?from=a@b.example',
            'note: ready',
            true,
            7,
            null,
            ['a', { b: 'c' }]
        ]) {
            expect(cardValue(value)).toEqual(value)
        }
    })

    it('hides a token in text, at any depth', () => {
        expect(cardValue({ a: [`key ${TOKEN}`] })).toEqual({ a: ['key [REDACTED:github-token]'] })
    })

    it('withholds a link with a user name whole, and hides one inside a longer text', () => {
        expect(cardValue('https://user:pw@ci.example.com/runs/1')).toBe('[REDACTED:link]')
        expect(cardValue('https:user:pw@ci.example.com')).toBe('[REDACTED:link]')
        expect(cardValue(`https://ci.example.com/?t=${TOKEN}`)).toBe(
            'https://ci.example.com/?t=[REDACTED:github-token]'
        )
        expect(cardValue('Log in at https://user:p@ss@ci.example.com/x now')).toBe(
            'Log in at [REDACTED:link] now'
        )
        expect(cardValue('clone (git+ssh://deploy@git.example.com/a\nthen build')).toBe(
            'clone ([REDACTED:link]\nthen build'
        )
    })

    it.each([
        'https:user:hunter2@ci.example.com',
        'https:/user:hunter2@ci.example.com',
        "https://user:hun'ter2@ci.example.com",
        'https://user:hun"ter2@ci.example.com',
        'https://user:<hunter2>@ci.example.com',
        'https://user:hunter2/x@ci.example.com',
        'https://login.example.com/?next=https://user:hunter2@ci.example.com',
        'https://proxy.example.com/https://user:hunter2@ci.example.com',
        'https://proxy.example.com/#https://user:hunter2@ci.example.com',
        'https://login.example.com/?next=https%3A%2F%2Fuser%3Ahunter2%40ci.example.com',
        'https://login.example.com/?next=https%253A%252F%252Fuser%253Ahunter2%2540ci.example.com',
        'next=https%3A%2F%2Fuser%3Ahunter2%40ci.example.com',
        'note:https:user:hunter2@ci.example.com',
        'postgres://app:hunter2@db-1:5432,db-2:5432/app',
        'postgres://hunter2@db-1:5432,db-2:5432/app',
        'next=https%3A%2F%2Fuser%3Ahunter2%40ci.example.com:8443/x',
        'next=https%3A%2F%2Fuser%3Ahunter2%40ci.example.com:8443/x&b=https://ci.example.com/',
        'next=https%3A%2F%2Fuser%3Ahunter2%40ci.example.com&b=https://user:pw@ci.example.com/',
        '?next=https%3A%2F%2Fabc%252Fdef%3Ahunter2%40ci.example.com',
        '?next=https%3A%2F%2Fuser%3Ahunter%252F34%40ci.example.com',
        '{"db":"postgres:\\/\\/app:hunter2@db:5432/app"}',
        'next=https:%5C%2F%5C%2Fuser:hunter2@ci.example.com'
    ])('hides %s, alone or in a text, as a value or as a key', (link) => {
        for (const text of [link, `see ${link} now`]) {
            expect(JSON.stringify(cardValue({ [text]: [text] })), text).not.toMatch(/hunter|hun.{0,2}ter/)
        }
        expect(cardLink(link)).toBeNull()
    })

    it.each([
        'postgres://db-1:5432,db-2:5432/app',
        'oci://alpine@sha256:abcdef',
        'https://app.example.com:${PORT}/',
        'https://',
        'file:///srv@acme/x',
        'https://ci.example.com/?by=a%40b.example',
        'mailto:a@b.example',
        'git@git.example.com:acme/web.git',
        '?redirect_uri=https%3A%2F%2Fapp.example.com&login_hint=alice%40example.com',
        '?redirect_uri=https%3A%2F%2Fapp.example.com%3A443&login_hint=alice%40example.com',
        '{"url":"https://ci.example.com","by":"a@b.example"}',
        '{"url":"https:\\/\\/ci.example.com","by":"a@b.example"}',
        'https://ci.example.com,alice@example.com',
        `docker-pullable://nginx:1.25@sha256:${'0f'.repeat(32)}`,
        `docker://alpine:3.19@sha256:${'a1'.repeat(32)}`,
        'postgres://db-1:5432,db-2:5432/app?owner=a@b.example'
    ])('shows %s as it was sent', (value) => {
        expect(cardValue({ [value]: `see ${value}` })).toEqual({ [value]: `see ${value}` })
    })
})
