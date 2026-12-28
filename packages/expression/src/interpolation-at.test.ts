// SPDX-License-Identifier: Apache-2.0
// Which `{{ … }}` a cursor is inside of, in a text that may be half typed.

import { describe, expect, it } from 'vitest'
import { interpolationAt } from './template.ts'

/** `marked` holds the cursor as `^`; answers the braces it is in, as text. */
const inside = (marked: string) => {
    const at = marked.indexOf('^')
    const source = marked.slice(0, at) + marked.slice(at + 1)
    const found = interpolationAt(source, at)

    return found && source.slice(found.start, found.end) + (found.end === undefined ? '…' : '')
}

describe('the braces a cursor is inside of', () => {
    it.each([
        ['a {{ ^x }} b', '{{ x }}'],
        ['a {^{ x }} b', '{{ x }}'],
        ['a {{ x }^} b', '{{ x }}'],
        ['{{ x | default("}}") ^}}', '{{ x | default("}}") }}'],
        ['{{ x | default("{{") ^}}', '{{ x | default("{{") }}'],
        ['{{ a }} {{ ^b }}', '{{ b }}']
    ])('%s', (marked, braces) => {
        expect(inside(marked)).toBe(braces)
    })

    it.each(['^a {{ x }}', 'a ^{{ x }}', 'a {{ x }}^', '\\{{ ^x }}', 'plain ^text', '^'])(
        'is in none: %s',
        (marked) => {
            expect(inside(marked)).toBeUndefined()
        }
    )

    it('takes `{{` with no end as one that runs on', () => {
        expect(inside('a {{ rel^')).toBe('{{ rel…')
        expect(inside('{{ rel^ then {{ b }}')).toBe('{{ rel then {{ b }}…')
        expect(inside('{{ rel then {{ ^b }}')).toBe('{{ b }}')
    })
})
