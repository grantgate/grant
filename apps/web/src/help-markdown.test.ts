// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { parseHelp } from './help-markdown.ts'

const HEAD = '---\ntitle: A thing\nsummary: What it is.\n---\n'
const read = (body: string) => parseHelp(HEAD + body, 'en/thing.md').body

describe('a help text', () => {
    it('has its title, its summary and what is related', () => {
        const text = parseHelp(
            '---\r\n\r\ntitle: A thing: what for\r\nsummary: What it is.\r\nrelated: [one, two.three]\r\n---\r\nWords.\r\n',
            'en/thing.md'
        )

        expect(text).toEqual({
            title: 'A thing: what for',
            summary: 'What it is.',
            related: ['one', 'two.three'],
            body: [{ p: ['Words.'] }]
        })
        expect(parseHelp(HEAD, 'en/thing.md').related).toEqual([])
    })

    it('is paragraphs, lists and code, with bold, code and links inside them', () => {
        expect(
            read(
                [
                    'One line',
                    'and the next of it, with `a < b` and **a [link](one.two) in bold**.',
                    '',
                    '- first',
                    '- second,',
                    '  still the second',
                    '',
                    '1. one',
                    '2. two',
                    '',
                    '```',
                    'cron: 0 18 * * FRI',
                    '',
                    '<kept> # as written',
                    '```',
                    'After it.'
                ].join('\n')
            )
        ).toEqual([
            {
                p: [
                    'One line and the next of it, with ',
                    { code: 'a < b' },
                    ' and ',
                    { bold: ['a ', { to: 'one.two', words: ['link'] }, ' in bold'] },
                    '.'
                ]
            },
            { list: [['first'], ['second, still the second']] },
            { list: [['one'], ['two']], numbered: true },
            { code: 'cron: 0 18 * * FRI\n\n<kept> # as written' },
            { p: ['After it.'] }
        ])
    })

    it.each([
        ['# A heading', 'not drawn'],
        ['> a quote', 'not drawn'],
        ['| a | table |', 'not drawn'],
        ['![a picture](one)', 'not drawn'],
        ['Words <b>in HTML</b>.', 'HTML is not drawn'],
        ['A [site](https://example.com).', 'by its key'],
        ['Words\n- then a list', 'after an empty line'],
        ['- a list\nthen words', 'is indented'],
        ['```\nnever closed', 'not closed'],
        ['- a\n  - b', 'holds no list'],
        ['1. a\n  2) b', 'not drawn'],
        ['- a\n1. b', 'numbered or it is not'],
        ['1. a\n- b', 'numbered or it is not'],
        ['5. five', 'counts from 1'],
        ['1. one\n\n2. two', 'counts from 1'],
        ['1) one', 'not drawn'],
        ['* one', 'not drawn'],
        ['+ one', 'not drawn'],
        ['~~~\ncode\n~~~', 'not drawn'],
        ['A heading\n===', 'not drawn'],
        ['A heading\n---', 'not drawn'],
        ['***', 'not drawn'],
        ['_ _ _', 'not drawn'],
        ['a | b\n--|--', 'not drawn'],
        ['    indented code', 'begin indented'],
        ['  ```\ncode\n  ```', 'begin indented'],
        ['Words\n  ```\ncode', 'not drawn'],
        ['Words\n  ```', 'not drawn'],
        ['*italic*', 'as it is written'],
        ['Some *italic* words.', 'as it is written'],
        ['Some _italic_ words.', 'as it is written'],
        ['Some __strong__ words.', 'as it is written'],
        ['Some ~~struck~~ words.', 'as it is written'],
        ['A stray ` mark.', 'as it is written'],
        ['See https://example.com today.', 'as it is written'],
        ['Salt &amp; pepper.', 'as it is written'],
        ['An \\[escape].', 'as it is written'],
        ['A [reference][one].', 'as it is written'],
        ['One  \nand two', 'line break'],
        ['One\\\nand two', 'line break'],
        ['One\\', 'line break'],
        ['- one  \n  two', 'line break'],
        ['See ![a picture](one) here.', 'a picture'],
        ['[one]: two', 'not drawn'],
        ['A word[^1].', 'as it is written'],
        ['[^1]: a note', 'not drawn']
    ])('refuses what the drawer does not draw: %j', (body, why) => {
        expect(() => read(body)).toThrow(why)
    })

    it('keeps the underscores of a name, and everything inside code', () => {
        expect(read('The project_admin role, and `**a** _b_ https://x`.')).toEqual([
            { p: ['The project_admin role, and ', { code: '**a** _b_ https://x' }, '.'] }
        ])
    })

    it.each([
        ['Words.', 'between ---'],
        ['---\nsummary: S.\n---\n', 'a title and a summary'],
        ['---\ntitle: T\n---\n', 'a title and a summary'],
        ['---\ntitle: T\ntitle: U\nsummary: S.\n---\n', 'once'],
        ['---\ntitle: T\nsummary: S.\ndocsUrl: /x\n---\n', 'once'],
        ['---\ntitle: T\nsummary: S.\nrelated: one\n---\n', 'a list'],
        ['---\ntitle: T\nsummary: S.\nrelated: [one two]\n---\n', 'a list of keys'],
        ['---\ntitle: <b>T</b>\nsummary: S.\n---\n', 'HTML is not drawn'],
        ['---\ntitle: T\nsummary: <i>S</i>.\n---\n', 'HTML is not drawn'],
        ['---\ntitle: **T**\nsummary: S.\n---\n', 'words alone'],
        ['---\ntitle: T\nsummary: Press `S`.\n---\n', 'words alone'],
        ['---\ntitle: T\nsummary: See [it](one).\n---\n', 'words alone'],
        ['---\ntitle: # T\nsummary: S.\n---\n', 'words alone'],
        ['---\ntitle: T\nsummary: At https://example.com.\n---\n', 'as it is written']
    ])('refuses a head it cannot read: %j', (source, why) => {
        expect(() => parseHelp(source, 'th/thing.md')).toThrow(why)
        expect(() => parseHelp(source, 'th/thing.md')).toThrow('th/thing.md')
    })
})
