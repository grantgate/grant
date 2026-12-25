// SPDX-License-Identifier: Apache-2.0
// What Grant keeps of the authors an announce names: nothing but a name, a login and a count.

import { describe, expect, it } from 'vitest'
import {
    keptAuthors,
    MAX_AUTHOR_COMMITS,
    MAX_AUTHOR_LOGIN,
    MAX_AUTHOR_NAME,
    MAX_AUTHORS,
    sameAuthors
} from './release-authors.ts'

const names = (given: unknown[]) => keptAuthors(given).authors.map(({ name }) => name)
const said = (given: unknown[]) => keptAuthors(given).warnings.map(({ message }) => message)

describe('the authors an announce names', () => {
    it('are the most commits first, those with as many in the order sent', () => {
        const given = [
            { name: 'Bo', commits: 2 },
            { name: 'Ann', login: 'ann', commits: 6 },
            { name: 'Cy', commits: 2 }
        ]

        expect(keptAuthors(given)).toEqual({
            authors: [
                { name: 'Ann', login: 'ann', commits: 6 },
                { name: 'Bo', login: null, commits: 2 },
                { name: 'Cy', login: null, commits: 2 }
            ],
            warnings: []
        })
    })

    it.each([
        ['left out', undefined, 0],
        ['negative', -3, 0],
        ['a part of one', 1.5, 0],
        ['text', '4', 0],
        ['more than any history has', 5e12, MAX_AUTHOR_COMMITS]
    ])('counts commits %s as %s', (_, commits, kept) => {
        expect(keptAuthors([{ name: 'Ann', commits }]).authors[0]?.commits).toBe(kept)
    })

    it.each([
        'Ann Lee <ann@acme.test>',
        'Ann Lee ann@acme.test',
        'Ann Lee <ann@buildhost>',
        'ann@acme.test Ann Lee',
        'Ann Lee ann@\u200Bacme.test',
        'Ann Lee ann@buildhost',
        'Ann Lee root@host.(none)',
        'Ann Lee "ann lee"@acme.test',
        'Ann Lee pat."ann lee".jr@acme.test',
        'Ann Lee ann@[192.0.2.1]',
        "Ann Lee pat.o'brien@acme.test",
        'Ann Lee <ann lee@acme.test>'
    ])('keeps no email address written into a name: %j', (name) => {
        expect(names([{ name }])).toEqual(['Ann Lee'])
        expect(said([{ name }])).toEqual([expect.stringContaining('email')])
    })

    it('shows one known only by an address by their login, or leaves them out', () => {
        expect(keptAuthors([{ name: 'ann@acme.test', login: 'ann' }]).authors).toEqual([
            { name: 'ann', login: 'ann', commits: 0 }
        ])
        expect(keptAuthors([{ name: 'ann@acme.test', login: 'ann@acme.test' }]).authors).toEqual([])
        expect(said([{ name: 'ann@acme.test' }])).toEqual([
            expect.stringContaining('email'),
            expect.stringContaining('1 of the authors')
        ])
    })

    it('leaves a handle, a lone @ and a nickname in quotes as they are', () => {
        const kept = ['@ann', 'Ann @ Acme', 'Ann @Acme', 'Ann "the fixer" Lee']

        expect(names(kept.map((name) => ({ name, login: '@ann' })))).toEqual(kept)
        expect(keptAuthors([{ name: 'Ann', login: '@ann' }]).authors[0]?.login).toBe('@ann')
    })

    it('reads no other key, and does not repeat it', () => {
        const kept = keptAuthors([{ name: 'Ann', email: 'ann@acme.test', token: 'secret-value' }])

        expect(kept.authors).toEqual([{ name: 'Ann', login: null, commits: 0 }])
        expect(kept.warnings).toEqual([{ field: 'authors', message: expect.stringContaining('other keys') }])
        expect(JSON.stringify(kept)).not.toContain('acme.test')
        expect(JSON.stringify(kept)).not.toContain('secret-value')
    })

    it('keeps one line with nothing unseen in it, cut at whole characters', () => {
        expect(names([{ name: '  Ann\u202E\n\tLee\u0000 ' }])).toEqual(['Ann Lee'])

        const [author] = keptAuthors([
            { name: '😀'.repeat(MAX_AUTHOR_NAME + 5), login: 'a'.repeat(MAX_AUTHOR_LOGIN + 5) }
        ]).authors

        expect(author?.name).toBe('😀'.repeat(MAX_AUTHOR_NAME))
        expect(author?.login).toHaveLength(MAX_AUTHOR_LOGIN)
    })

    it('leaves out what names nobody, and says how many', () => {
        const given = [null, 'Ann', 7, {}, { name: ' ' }, { name: 'Bo' }]

        expect(names(given)).toEqual(['Bo'])
        expect(said(given)).toEqual([expect.stringContaining('5 of the authors')])
    })

    it('keeps those with the most commits when there are too many', () => {
        const given = Array.from({ length: MAX_AUTHORS + 2 }, (_, at) => ({ name: `a${at}`, commits: at }))
        const { authors, warnings } = keptAuthors(given)

        expect(authors).toHaveLength(MAX_AUTHORS)
        expect(authors[0]?.name).toBe(`a${MAX_AUTHORS + 1}`)
        expect(authors.at(-1)?.name).toBe('a2')
        expect(warnings).toEqual([{ field: 'authors', message: expect.stringContaining('only') }])
    })
})

describe('sameAuthors', () => {
    const ann = { name: 'Ann', login: 'ann', commits: 2 }
    const bo = { name: 'Bo', login: null, commits: 2 }

    it('does not mind the order, and minds everything else', () => {
        expect(sameAuthors([ann, bo], [bo, ann])).toBe(true)
        expect(sameAuthors([ann], [ann, bo])).toBe(false)
        expect(sameAuthors([ann], [{ ...ann, commits: 3 }])).toBe(false)
        expect(sameAuthors([ann], [{ ...ann, login: null }])).toBe(false)
        expect(sameAuthors([ann, ann], [ann, bo])).toBe(false)
    })
})
