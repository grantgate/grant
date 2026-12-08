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

    it.each([
        ['no token', 'release', /no token/],
        ['a role twice', 'YYYY.YY', /year twice/],
        ['MINOR and MICRO with nothing between', 'MINORMICRO', /separator/],
        ['a varying-width month next to a number', 'YYYYMMDD', /separator.*MM/],
        ['a varying-width token next to a digit', 'MICRO1', /separator/],
        ['four of one token', 'MINORMINORMINORMINORx', /minor twice/]
    ])('refuses %s', (_, format, message) => {
        expect(parseCalverFormat(format)).toEqual({ ok: false, message: expect.stringMatching(message) })
    })
})
