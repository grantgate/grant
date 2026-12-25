// SPDX-License-Identifier: Apache-2.0
// Reading a template as written. That it reads as the renderer's parser does is checked in apps/server.

import { describe, expect, it } from 'vitest'
import { templatePieces, textAround } from './template.ts'

const read = { secret: false }
const secret = { secret: true }

// The test runs on Node; the package's own types stay free of it.
type CpuUsage = { user: number; system: number }
const node = globalThis as unknown as { process: { threadCpuUsage(since?: CpuUsage): CpuUsage } }

/** The CPU time `work` takes, in milliseconds: the least of three. */
const cpuMs = (work: () => void) =>
    Math.min(
        ...[1, 2, 3].map(() => {
            const before = node.process.threadCpuUsage()
            work()
            const { user, system } = node.process.threadCpuUsage(before)
            return (user + system) / 1000
        })
    )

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

    // Each text is also read at an eighth of its length. Linear work takes about eight times as long on the
    // whole text, and work that grows with the square of the length about sixty-four times. CPU time does not
    // count the wait for a busy machine, and the floor covers a CPU clock that moves a few milliseconds at a
    // time.
    it.each([
        ['{', 400_000],
        ['{{ "', 100_000],
        ['\\{{', 400_000],
        ['{{}}', 400_000]
    ])('reads %j, %i times over, in one pass', { timeout: 60_000 }, (piece, count) => {
        const reading = (times: number) => () => templatePieces(piece.repeat(times))

        expect(cpuMs(reading(count))).toBeLessThan(24 * Math.max(cpuMs(reading(count / 8)), 10))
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
