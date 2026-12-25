// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
    elide,
    graphemeLength,
    plainText,
    richText,
    safeUrl,
    sanitizeValue,
    truncate,
    truncateRich
} from './text.ts'

const lit = (text: string) => ({ text, value: false })
const val = (text: string) => ({ text, value: true })

describe('markdown-lite', () => {
    it('styles the builder’s own text', () => {
        expect(
            richText([lit('**Deploy** _now_ with `make ship` · [docs](https://docs.example.com/a)')])
        ).toEqual([
            { text: 'Deploy', bold: true },
            { text: ' ' },
            { text: 'now', italic: true },
            { text: ' with ' },
            { text: 'make ship', code: true },
            { text: ' · ' },
            { text: 'docs', href: 'https://docs.example.com/a' }
        ])
    })

    it('keeps markup inside a value as plain text', () => {
        expect(richText([lit('Tag: '), val('**v1** [x](https://evil.example) `c` _i_')])).toEqual([
            { text: 'Tag: **v1** [x](https://evil.example) `c` _i_' }
        ])
    })

    it('never pairs a marker inside a value with the builder’s own', () => {
        expect(plainText(richText([val('**'), lit('x**')]))).toBe('**x**')
        expect(richText([val('**'), lit('x**')]).some((inline) => inline.bold)).toBe(false)
        expect(richText([val('['), lit('a](https://x.example)')]).some((inline) => inline.href)).toBe(false)
        expect(richText([val('_'), lit('x_')]).some((inline) => inline.italic)).toBe(false)
        expect(richText([val('`'), lit('x`')]).some((inline) => inline.code)).toBe(false)
    })

    it('styles a value wrapped by the builder', () => {
        expect(richText([lit('**'), val('v1.4.2'), lit('** is ready')])).toEqual([
            { text: 'v1.4.2', bold: true },
            { text: ' is ready' }
        ])
    })

    it('lets a link point at a value, but only over https', () => {
        expect(
            richText([lit('[Pull request]('), val('https://github.com/acme/web/pull/1'), lit(')')])
        ).toEqual([{ text: 'Pull request', href: 'https://github.com/acme/web/pull/1' }])
        expect(richText([lit('[x]('), val('javascript:alert(1)'), lit(')')])).toEqual([{ text: 'x' }])
        expect(richText([lit('[x](http://plain.example)')])).toEqual([{ text: 'x' }])
    })

    it('leaves snake_case, lone markers and unpaired markers as written', () => {
        for (const text of ['deploy_to_prod', 'a * b', '**open', '_open', 'a `b', '[x](y']) {
            expect(plainText(richText([lit(text)]))).toBe(text)
        }
    })
})

/** Right-to-left override and left-to-right isolate, written as code points so the source stays readable. */
const RLO = String.fromCharCode(0x202e)
const LRI = String.fromCharCode(0x2066)

describe('URLs (D-08.23)', () => {
    it('never lets a value choose the host, and encodes values after a written host', () => {
        expect(safeUrl([lit('https://'), val('evil.test/phish?'), lit('.example.com/t')])).toBeUndefined()
        expect(safeUrl([lit('https://a.example'), val('/x')])).toBeUndefined()
        expect(safeUrl([lit('https://a.example/t?q='), val('v1&admin=1'), lit('&x=1')])).toBe(
            'https://a.example/t?q=v1%26admin%3D1&x=1'
        )
        expect(safeUrl([lit('https://a.example/'), val('../admin')])).toBe('https://a.example/..%2Fadmin')
    })

    it('takes a whole URL from one value, and only https', () => {
        expect(safeUrl([val('https://cdn.example.com/a.png')])).toBe('https://cdn.example.com/a.png')
        expect(safeUrl([val('javascript:alert(1)')])).toBeUndefined()
        expect(safeUrl([val('https://evil.example/'), lit('x')])).toBeUndefined()
        expect(safeUrl([lit('http://a.example/')])).toBeUndefined()
    })

    it('applies the same rule to markdown-lite links', () => {
        expect(richText([lit('[x](https://a.example/t?q='), val('a&b=1'), lit(')')])).toEqual([
            { text: 'x', href: 'https://a.example/t?q=a%26b%3D1' }
        ])
        expect(richText([lit('[x](https://'), val('evil.test'), lit('/a)')])).toEqual([{ text: 'x' }])
    })
})

describe('values and truncation', () => {
    it('removes bidi controls and NUL from values', () => {
        expect(sanitizeValue(`a${RLO}b${LRI}c${String.fromCharCode(0)}d`)).toBe('abcd')
    })

    it.each([
        ['a bell', '\u0007'],
        ['an escape', '\u001B'],
        ['a soft hyphen', '\u00AD'],
        ['a zero-width space', '\u200B'],
        ['a direction mark', '\u200F'],
        ['a word joiner', '\u2060'],
        ['a byte order mark', '\uFEFF'],
        ['a lone surrogate', '\uD800'],
        ['a tag character', '\u{E0041}']
    ])('removes %s from a value', (_, unseen) => {
        expect(sanitizeValue(`v1${unseen}.2`)).toBe('v1.2')
    })

    it('removes a joiner beside ASCII, and keeps the one that is part of a word or an emoji', () => {
        expect(sanitizeValue('v1\u200D.2\u200C app\u200C:1')).toBe('v1.2 app:1')

        const kept = 'می\u200Cروم क्\u200Dष 👩\u200D💻 🏳️\u200D🌈 \u06001 รุ่น\n\t2\r\n'

        expect(sanitizeValue(kept)).toBe(kept)
    })

    it('makes a space of what only separates lines', () => {
        expect(sanitizeValue('one\u2028two\u2029three')).toBe('one two three')
    })

    it('counts and cuts Thai by grapheme, never splitting a vowel or tone mark', () => {
        const thai = 'ที่นี่มีน้ำ'

        // ที่ / นี่ / มี / น้ำ
        expect(graphemeLength(thai)).toBe(4)
        expect(truncate(thai, 3)).toEqual({ text: 'ที่นี่…', cut: true })
        expect(truncate(thai, 4)).toEqual({ text: thai, cut: false })
    })

    it('cuts rich text but keeps its styles', () => {
        expect(truncateRich([{ text: 'Deploy', bold: true }, { text: ' everything now' }], 9)).toEqual({
            text: [{ text: 'Deploy', bold: true }, { text: ' e…' }],
            cut: true
        })
    })
})

describe('a text with its middle left out', () => {
    it.each([
        ['Production', 10, 'Production'],
        ['Production, Europe', 10, 'Produ…rope'],
        ['Production, Europe', 2, 'P…'],
        // Counted as a reader counts, and no character is split.
        ['👩‍🚀👩‍🚀👩‍🚀👩‍🚀', 3, '👩‍🚀…👩‍🚀']
    ])('keeps both ends of %s in %i characters', (text, limit, kept) => {
        expect(elide(text, limit)).toBe(kept)
    })
})
