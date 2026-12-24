// SPDX-License-Identifier: Apache-2.0
// Reading a template as written. That it reads as the renderer's parser does is checked in apps/server.

import { describe, expect, it } from 'vitest'
import { templatePieces, textAround } from './template.ts'

const read = { secret: false }
const secret = { secret: true }

describe('templatePieces', () => {
    it.each([
        ['', ['']],
        ['plain text }}', ['plain text }}']],
        ['a {{ release.tag }} b', ['a ', read, ' b']],
        ['{{ a }}{{ secrets.T }}', ['', read, '', secret, '']],
        ['{{ secretsX.T }} {{ release.fields.secrets }}', ['', read, ' ', read, '']],
        // Escaped, so only text.
        ['\\{{ secrets.T }}', ['{{ secrets.T }}']],
        ['a\\{{b {{ c }}', ['a{{b ', read, '']],
        // Never closed: the renderer's parser refuses it, so it is left as text.
        ['a {{ secrets.T', ['a {{ secrets.T']],
        ['{{ a }} {{ b', ['', read, ' {{ b']],
        // A `}}` inside a quoted argument does not end the interpolation.
        ['{{ a | default("}} {{ secrets.T }}") }}!', ['', read, '!']],
        ["{{ a | default('\\'}}') }}", ['', read, '']]
    ])('reads %j', (value, pieces) => {
        expect(templatePieces(value)).toEqual(pieces)
    })

    it.each(['{', '{{ "', '\\{{', '{{}}'])('reads a million of %j in one pass', (piece) => {
        expect(templatePieces(piece.repeat(1_000_000)).length).toBeGreaterThan(0)
    })
})

describe('textAround', () => {
    it('gives the text around the interpolations', () => {
        expect(textAround('a-{{ b }}/{{ c }}')).toEqual(['a-', '/', ''])
        expect(textAround('plain')).toEqual(['plain'])
    })

    it('counts adjacent interpolations as one, which can give no less', () => {
        expect(textAround('{{ a }}{{ b }}{{ c }}')).toEqual(['', ''])
        expect(textAround('x{{ a }}{{ b }}y{{ c }}')).toEqual(['x', 'y', ''])
    })

    it('gives nothing of a template that reads a secret', () => {
        expect(textAround('a {{ b }} {{ secrets.T }}')).toBeUndefined()
    })
})
