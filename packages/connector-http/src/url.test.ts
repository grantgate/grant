// SPDX-License-Identifier: Apache-2.0
// `path` may never change where a request goes, or leave the path of the connection's base URL (11 §18).

import { describe, expect, it } from 'vitest'
import { baseUrlOf, joinPath } from './url.ts'

const base = new URL('https://deploy.acme.example/api/v2')
const under = 'https://deploy.acme.example/api/v2'

describe('joinPath', () => {
    it.each([
        ['/', `${under}/`],
        ['/deploys', `${under}/deploys`],
        ['/apps/web/releases/v1.2.3', `${under}/apps/web/releases/v1.2.3`],
        ['/branches/feature%2Flogin/..hidden', `${under}/branches/feature%2Flogin/..hidden`],
        ['/run?env=prod&to=a/../b', `${under}/run?env=prod&to=a/../b`],
        // Inside a path these are only characters: the host is already written.
        ['/@evil.example', `${under}/@evil.example`],
        ['/https://evil.example/x', `${under}/https://evil.example/x`],
        ['/caf%C3%A9/..x/...more', `${under}/caf%C3%A9/..x/...more`],
        ['/sale/100%2525', `${under}/sale/100%2525`],
        // Only the path before `?` is read by a server as a path.
        ['/search?q=a%0Ab&r=%FF', `${under}/search?q=a%0Ab&r=%FF`],
        // `encodeURIComponent` leaves `'`, which a URL parser would rewrite in a query: written so first.
        ["/by/O'Brien?by=O'Brien", `${under}/by/O'Brien?by=O%27Brien`]
    ])('appends %s to the base path', (path, expected) => {
        expect(joinPath(base, path)?.href).toBe(expected)
    })

    it.each([
        '',
        'deploys',
        '//evil.example/x',
        '@evil.example',
        '.evil.example',
        ':8443/x',
        'https://evil.example/x',
        '\\\\evil.example',
        '/\\evil.example',
        '/a\\..\\b',
        '/..',
        '/../admin',
        '/a/../../admin',
        '/./a',
        '/%2e%2e/admin',
        '/.%2E/admin',
        '/%2e./admin',
        '/..%2fadmin',
        '/%2E%2E%2Fadmin',
        '/%252e%252e/admin',
        '/%5c..%5cadmin',
        '/..;/admin',
        '/..%3B%0Aadmin/x',
        '/..%3badmin',
        '/..%3fx',
        '/..%23x',
        '/.%252e%3Fx',
        '/..%20/admin',
        '/%20../admin',
        '/a%00b',
        '/..%00/x',
        '/a%0D%0Ab',
        '/a%7F',
        // Overlong, truncated and surrogate UTF-8: some servers still read a dot or a slash.
        '/%c0%ae%c0%ae/admin',
        '/..%c0%afadmin',
        '/%e0%80%ae./admin',
        '/%25c0%25ae/admin',
        '/a%C3',
        '/a%ff',
        '/%ed%a0%80',
        // Full-width dots and slash, and the `%u` form.
        '/%ef%bc%8e%ef%bc%8e/admin',
        '/..%ef%bc%8fadmin',
        '/%25u002e%25u002e/admin',
        // Full-width percent signs, and other characters NFKC makes URL syntax of.
        '/%EF%BC%852e%EF%BC%852e%EF%BC%852fadmin',
        '/%EF%B9%AA2e%EF%B9%AA2e/admin',
        '/a%EF%BC%8Fb',
        '/a%EF%BC%BCb',
        '/a%E2%84%85b',
        '/v1%E2%80%A4',
        // Encoded deeper than is undone.
        '/%2525252525252e%2525252525252e/admin',
        '/a#fragment',
        '/a?b#c',
        '/a b',
        '/.\t./admin',
        '/a\r\nHost: evil.example',
        '/é',
        '/50%',
        '/{{ release.tag }}'
    ])('refuses %j', (path) => {
        expect(joinPath(base, path)).toBeUndefined()
    })

    it('keeps the host and port of a base URL without a path', () => {
        const root = new URL('https://deploy.acme.example:8443')

        expect(joinPath(root, '/x')?.href).toBe('https://deploy.acme.example:8443/x')
        expect(joinPath(root, '//evil.example')).toBeUndefined()
    })
})

describe('baseUrlOf', () => {
    it.each([
        'HTTPS://Deploy.Acme.example',
        'https://deploy.acme.example:8443/a/b/',
        'https://[2001:db8::1]:8443/api',
        'https://deploy.acme.example/team%2Fapp/.well-known'
    ])('reads %s', (baseUrl) => {
        expect(baseUrlOf({ baseUrl })).toBeDefined()
    })

    it.each([
        'https:\\\\h.example\\x',
        'https://h.example\\x',
        'https:/h.example',
        'https:h.example',
        'https:///h.example',
        ' https://h.example',
        'https://h.example\n',
        'https://h.exa\tmple',
        'https://h.example/a b',
        'https://h.example/a\u200b',
        'https://%65vil.example',
        'https://h.example/a/../b',
        'https://h.example/a/%2e%2e/b',
        'https://h.example/a%2F..%2Fb',
        'https://h.example/a%00'
    ])('refuses %j rather than rewrite it', (baseUrl) => {
        expect(baseUrlOf({ baseUrl })).toBeUndefined()
    })

    it('reads an http or https base URL', () => {
        expect(baseUrlOf({ baseUrl: 'https://deploy.acme.example/api' })?.pathname).toBe('/api')
        expect(baseUrlOf({ baseUrl: 'http://deploy.internal' })?.protocol).toBe('http:')
    })

    it.each([
        undefined,
        {},
        { baseUrl: 7 },
        { baseUrl: 'deploy.acme.example' },
        { baseUrl: 'ftp://deploy.acme.example' },
        { baseUrl: 'https://user:pass@deploy.acme.example' },
        { baseUrl: 'https://deploy.acme.example?key=1' },
        { baseUrl: 'https://deploy.acme.example#x' }
    ])('refuses %j', (config) => {
        expect(baseUrlOf(config)).toBeUndefined()
    })
})
