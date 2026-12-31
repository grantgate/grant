// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { parseCalverFormat } from './calver.ts'

describe('parseCalverFormat', () => {
    it('reads tokens longest first, and keeps other characters as literals', () => {
        const format = parseCalverFormat('YYYY.0M.0D-MICRO')

        expect(
            format.ok && format.parts.map((part) => ('token' in part ? part.token.name : part.literal))
        ).toEqual(['YYYY', '.', '0M', '.', '0D', '-', 'MICRO'])
    })

    it('takes fixed-width tokens side by side', () => {
        expect(parseCalverFormat('YYYY0M0D').ok).toBe(true)
        expect(parseCalverFormat('YYYY0M0D.MICRO').ok).toBe(true)
    })

    it('suggests a fixed-width token only where one exists', () => {
        expect(parseCalverFormat('MINORMICRO')).toEqual({
            ok: false,
            message: 'needs a separator such as "." next to MINOR',
            words: { id: 'CFG-103.calver_separator', params: { token: 'MINOR' } }
        })
    })

    it.each([
        ['no token', '...', /no token/],
        ['a word', 'release', /"r" outside a token/],
        ['the letter O for zero', 'YYYY.0M.OD', /"O" outside a token/],
        ['an unknown token', 'YYYY.WW', /"W" outside a token.*YYYY, YY, MM/],
        ['a lone M', 'YYYY.M.0D', /"M" outside a token/],
        ['a role twice', 'YYYY.YY', /year twice/],
        ['MINOR and MICRO with nothing between', 'MINORMICRO', /separator/],
        ['a varying-width month next to a number', 'YYYYMMDD', /separator.*MM, or 0M for a two-digit one/],
        ['a varying-width token next to a digit', 'MICRO1', /separator/],
        ['four of one token', 'MINOR.MINOR.MINOR.MINOR', /minor twice/]
    ])('refuses %s', (_, format, message) => {
        const refused = { ok: false, message: expect.stringMatching(message), words: expect.anything() }

        expect(parseCalverFormat(format)).toEqual(refused)
    })
})
