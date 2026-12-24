// SPDX-License-Identifier: Apache-2.0
// A connector may not import the renderer (07 §12): it reads a template as written with the scanner of
// connector-sdk. That the two read alike is checked here, where both are at hand.

import { templatePieces } from '@grantgate/connector-sdk'
import { parseTemplate } from '@grantgate/expression'
import { expect, it } from 'vitest'

it.each([
    'plain: text',
    '{{ secrets.T }}',
    '{{secrets.T}}',
    '{{\tsecrets.T\t}}',
    '{{ secrets["T"] }}',
    "{{ secrets['a}}b'] }}",
    '{{ secrets }}',
    'key {{ secrets.T | upper }}!',
    '\\{{ secrets.T }}',
    '\\\\{{ secrets.T }}',
    '\\{{{ secrets.T }}',
    '{{ actor.name }}\\{{ secrets.T }}',
    '{ {{ secrets.T }} }',
    '{{ a }}{{ secrets.T }}',
    '{{ a | default("}} {{ secrets.T }}") }}',
    "{{ a | default('\\'}} {{ secrets.T }}') }}",
    '{{ a | default("{{") }}{{ secrets.T }}',
    '{{ a | default(":") }}',
    '{{ a | default("x}}") }}:',
    '{{ a["}}:"] }}',
    '{{ secretsX.T }}',
    '{{ secrets-x.T }}',
    '{{ release.fields.secrets }}',
    '}} {{ a }} "'
])('reads %j as the renderer’s parser does', (template) => {
    const { ast, issues } = parseTemplate(template)
    const parts = ast?.parts ?? []
    const pieces = templatePieces(template)

    expect(issues).toEqual([])
    // Text first and last, one interpolation between each two.
    expect(pieces.map((piece) => typeof piece)).toEqual(
        pieces.map((_, at) => (at % 2 === 0 ? 'string' : 'object'))
    )
    expect(pieces.filter((piece) => typeof piece !== 'string')).toEqual(
        parts.flatMap((part) =>
            part.kind === 'interpolation' ? [{ secret: part.path[0] === 'secrets' }] : []
        )
    )
    expect(pieces.filter((piece) => typeof piece === 'string').join('')).toBe(
        parts.map((part) => (part.kind === 'text' ? part.value : '')).join('')
    )
})
