// SPDX-License-Identifier: Apache-2.0
// What is kept of a target's answer (11 §18.2): what its JSON Pointers name, safe addresses, nothing sent.

import { describe, expect, it } from 'vitest'
import { keptOf } from './answer.ts'

const base = new URL('https://deploy.acme.example/api')
const asked = {
    runRef: { pointer: '/run/id', urlPointer: '/run/a~1b' },
    links: [
        { label: 'Logs', pointer: '/list/0' },
        { label: 'Diff', pointer: '/list/1' }
    ]
}
const nothing = {
    id: undefined,
    url: undefined,
    links: [],
    missing: ['runRef', 'runRef.urlPointer', 'links[0]', 'links[1]']
}
const kept = (answer: unknown, sent: string[] = [], from = base) =>
    keptOf(typeof answer === 'string' ? answer : JSON.stringify(answer), asked, from, sent)

describe('keptOf', () => {
    it('takes what the pointers name, through escapes and list indexes', () => {
        expect(
            kept({
                run: { id: 42, 'a/b': 'https://ci.acme.example/runs/42' },
                list: ['https://ci.acme.example/logs', 'https://CI.acme.example/diff?from=v1']
            })
        ).toEqual({
            id: '42',
            url: 'https://ci.acme.example/runs/42',
            links: [
                { label: 'Logs', url: 'https://ci.acme.example/logs' },
                { label: 'Diff', url: 'https://ci.acme.example/diff?from=v1' }
            ],
            missing: []
        })
    })

    it.each([
        ['a page that is not JSON', '<html>ok</html>'],
        ['nothing', ''],
        ['other fields', '{"ok":true}'],
        ['values of other kinds', '{"run":{"id":{},"a/b":7},"list":[null,true]}'],
        ['numbers and text too large', `{"run":{"id":1e300,"a/b":""},"list":["${'x'.repeat(3000)}"]}`],
        [
            'addresses that are not safe',
            '{"run":{"id":"","a/b":"javascript:alert(1)"},"list":["http://ci.acme.example","https://u:p@ci.acme.example"]}'
        ],
        ['relative and broken addresses', '{"run":{"a/b":"/runs/1"},"list":["https://a b","https://"]}']
    ])('keeps nothing of %s', (_, answer) => {
        expect(kept(answer)).toEqual(nothing)
    })

    it('reads only what the answer itself holds', () => {
        for (const pointer of ['/list/length', '/constructor/name', '/__proto__', '/list/00']) {
            const found = keptOf('{"list":["a"]}', { runRef: { pointer }, links: [] }, base, [])

            expect(found).toMatchObject({ id: undefined, missing: ['runRef'] })
        }
    })

    it('keeps no value that holds something sent, however it is written', () => {
        const secret = 'Sentinel/secret+4f1c 9e=='
        const once = encodeURIComponent(secret)
        const answer = {
            run: { id: `x-${secret.toUpperCase()}-y`, 'a/b': `https://x.test/?t=${once}` },
            list: [`https://x.test/?t=${encodeURIComponent(once)}`, 'https://GRANT_RUN_SENTINEL.x.test/']
        }

        expect(kept(answer, [secret, 'grant_run_sentinel'])).toEqual(nothing)
        // As a form writes it, with `+` for a space.
        expect(kept({ run: { id: new URLSearchParams({ t: secret }).toString() } }, [secret]).id).toBe(
            undefined
        )
    })

    const linked = (url: string, secret: string) =>
        keptOf(
            JSON.stringify({ u: url, id: url }),
            { runRef: { pointer: '/id' }, links: [{ label: 'L', pointer: '/u' }] },
            base,
            [secret]
        )

    it.each([
        // The secret itself holds `%XX`, so its echo matches at one depth of decoding only.
        ['pa%41ss%2Fword', 'https://x.test/t/pa%2541ss%252Fword'],
        ['pa%41ss%2Fword', 'https://x.test/t/pa%252541ss%25252Fword'],
        ['pa%41ss%2Fword', 'https://x.test/t/paAss/word'],
        // Written as a form does, then encoded again: the `+` shows only after decoding.
        ['pa ss', 'https://x.test/?t=pa%2Bss'],
        // Rewritten by the URL parser.
        ['pa/ssword', 'https://x.test/t/pa/x/../ssword'],
        ['pa/ssword', 'https://x.test/t/pa/x/%2e%2e/ssword'],
        ['password', 'https://ｐａｓｓｗｏｒｄ.x.test/'],
        ['pa ss/w+rd', 'https://x.test/?t=pa+ss%2Fw%2Brd'],
        ['pa\\ssword', 'https://x.test/t/pa/ssword'],
        // Lower case and punycode, as a host carries it.
        ['Gehéim-Wört', 'https://GEHÉIM-WÖRT.x.test/'],
        ['Gehéim-Wört', `https://${new URL('https://gehéim-wört.x.test').host}/`],
        // Escaped as JSON inside a string.
        ['pa"ss\\word', 'https://x.test/t/pa%5C%22ss%5C%5Cword']
    ])('keeps no link that echoes %j as %j', (secret, url) => {
        expect(linked(url, secret)).toMatchObject({
            links: [],
            missing: expect.arrayContaining(['links[0]'])
        })
    })

    it('keeps no reference or link that echoes a secret the URL parser would rewrite', () => {
        expect(linked('https://x.test/t/pa\\ssword', 'pa\\ssword')).toMatchObject({
            id: undefined,
            links: []
        })
        expect(linked('pa%2541ss', 'pa%41ss')).toMatchObject({ id: undefined, links: [] })
    })

    it('refuses a backslash in a link: a URL parser would rewrite it', () => {
        expect(linked('https://x.test\\a', 'unrelated').links).toEqual([])
        expect(linked('https://x.test/?q=a\\b', 'unrelated').links).toEqual([])
    })

    it.each([
        ['a lone surrogate', 'run-\ud800'],
        ['an invisible character', 'run-\u200b'],
        ['a direction override', 'run-\u202e1'],
        ['a line separator', 'run-\u2028'],
        ['only spaces', ' \u00a0 ']
    ])('keeps no reference holding %s', (_, id) => {
        expect(kept({ run: { id } }).id).toBeUndefined()
    })

    it.each(['https://x.test/\ud800', 'https://x.test/a\u200bb'])('keeps no link written as %j', (url) => {
        expect(linked(url, 'unrelated').links).toEqual([])
    })

    it.each([
        ['Sent/inel', '{"t":"Sent\\/inel"}'],
        ['a&b<c', '{"t":"a\\u0026b\\u003cc"}'],
        ['clé-secrète', '{"t":"cl\\u00e9-secr\\u00e8te"}'],
        ['Sent/inel', '{"u":"?a=1\\u0026t=Sent%2Finel"}']
    ])('keeps no reference that echoes %j inside JSON, as in %j', (secret, id) => {
        expect(linked(id, secret).id).toBeUndefined()
    })

    it('keeps nothing still encoded after the last layer that is undone', () => {
        expect(linked('https://x.test/%2525252525252541', 'unrelated')).toMatchObject({
            id: undefined,
            links: []
        })
    })

    it.each([
        'https://deploy.acme.example/runs/1',
        'https://DEPLOY.acme.example:443/runs/1',
        'https://deploy.acme.example?run=1'
    ])('does not take the connection’s own host for an echo: %s', (url) => {
        const found = linked(url, 'deploy')

        expect(found.links).toHaveLength(1)
        expect(found.id).toBe(url)
    })

    it.each([
        'https://deploy.acme.example/u/deploy',
        'https://deploy.acme.example.evil.test/x',
        'https://deploy.acme.example:8443/x',
        'http://deploy.acme.example/x',
        'https://deploy.acme.example@x.test/'
    ])('still looks for what was sent in %s', (url) => {
        expect(linked(url, 'deploy')).toMatchObject({ id: undefined, links: [] })
    })

    it('takes an http address only from the origin of an http base URL', () => {
        const answer = {
            run: { id: 'r-1', 'a/b': 'http://deploy.internal/runs/1' },
            list: ['http://other.internal/', 'https://ci.acme.example/']
        }

        expect(kept(answer, [], new URL('http://deploy.internal'))).toEqual({
            id: 'r-1',
            url: 'http://deploy.internal/runs/1',
            links: [{ label: 'Diff', url: 'https://ci.acme.example/' }],
            missing: ['links[0]']
        })
    })
})
