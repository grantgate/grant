// SPDX-License-Identifier: Apache-2.0

import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import type { ContextId } from './contexts.ts'
import { checkTemplate, parseTemplate, type Target, TEMPLATE_LIMITS } from './template.ts'

/** What a template is refused for, by its first issue: as it is read, or as it is checked where it stands. */
function refused(source: string, target: Target, context: ContextId, secrets: boolean) {
    const { ast, issues } = parseTemplate(source)

    return ast ? checkTemplate(ast, context, target, { secrets })[0] : issues[0]
}

interface Case {
    id: string
    source: string
    params?: Record<string, unknown>
    target?: Target
    context?: ContextId
    secrets?: boolean
}

const filters = expect.arrayContaining(['default', 'date', 'join'])
const many = '{{ release.tag }}'.repeat(TEMPLATE_LIMITS.interpolations + 1)

const CASES: Case[] = [
    { id: 'TPL-100', source: 'a {{ release.tag' },
    { id: 'TPL-101', source: '{{ }}' },
    { id: 'TPL-102.character', source: '{{ release.tag ! }}', params: { found: '!' } },
    { id: 'TPL-102.name', source: '{{ release. }}', params: { at: ' ' } },
    { id: 'TPL-102.name_end', source: '{{ release.}}' },
    { id: 'TPL-102.key', source: '{{ release.__proto__ }}', params: { name: '__proto__' } },
    { id: 'TPL-102.index', source: '{{ release.fields[x] }}' },
    { id: 'TPL-102.bracket', source: '{{ release.fields[1 }}' },
    {
        id: 'TPL-102.secret',
        source: '{{ secrets.a.b }}',
        context: 'executor.config',
        target: 'header',
        secrets: true
    },
    { id: 'TPL-103.name', source: '{{ release.tag | 1 }}', params: { at: '1 ' } },
    { id: 'TPL-103.name_end', source: '{{ release.tag |}}' },
    { id: 'TPL-103.unknown', source: '{{ release.tag | shout }}', params: { name: 'shout', filters } },
    { id: 'TPL-104.filters', source: `{{ release.tag${' | trim'.repeat(6)} }}`, params: { max: 5 } },
    { id: 'TPL-104.argument', source: '{{ release.tag | default(x) }}' },
    { id: 'TPL-104.paren', source: '{{ release.tag | default("a" }}', params: { name: 'default' } },
    {
        id: 'TPL-104.arguments',
        source: '{{ release.tag | default }}',
        params: { name: 'default', min: 1, max: 1, got: 0, same: 'yes' }
    },
    {
        id: 'TPL-104.arguments',
        source: '{{ release.tag | truncate }}',
        params: { name: 'truncate', min: 1, max: 2, got: 0, same: 'no' }
    },
    {
        id: 'TPL-104.secret',
        source: '{{ secrets.A | trim }}',
        context: 'executor.config',
        target: 'header',
        secrets: true
    },
    { id: 'TPL-110.namespace', source: '{{ nothing.here }}', params: { name: 'nothing' } },
    { id: 'TPL-120', source: '{{ secrets.A }}' },
    { id: 'TPL-131.start', source: 'https://example.com', target: 'url' },
    { id: 'TPL-131.fragment', source: '/a#b', target: 'url' },
    { id: 'TPL-131.backslash', source: '/a\\b', target: 'url' },
    {
        id: 'TPL-132.long',
        source: 'a'.repeat(TEMPLATE_LIMITS.sourceChars + 1),
        params: { max: TEMPLATE_LIMITS.sourceChars }
    },
    { id: 'TPL-140', source: many, params: { max: TEMPLATE_LIMITS.interpolations } }
]

describe('the words of a refused template', () => {
    it.each(CASES)('names $id', ({ id, source, params, target, context, secrets }) => {
        const found = refused(source, target ?? 'text', context ?? 'card', secrets ?? false)

        expect(found?.words).toEqual(params ? { id, params } : { id })
        expect(untold(found as NonNullable<typeof found>)).toEqual([])
    })
})
