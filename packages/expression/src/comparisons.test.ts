// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { comparisonsOf, type Operand } from './comparisons.ts'

const sides = (source: string) =>
    comparisonsOf(source, 'rule.when').map(({ op, left, right }) => [left, op, right])
const name = (path: string): Operand => ({ name: path.split('.') })
const literal = (value: string | number | bigint | boolean | null): Operand => ({ literal: value })
const other: Operand = { other: true }

describe('comparisonsOf', () => {
    it('tells names, written values, lists and calls apart', () => {
        expect(sides('release.version.major == 1 && "a" != release.tag')).toEqual([
            [name('release.version.major'), '==', literal(1n)],
            [literal('a'), '!=', name('release.tag')]
        ])
        // A minus belongs to the number, however it is written, and a `uint` is its number.
        expect(sides('release.revision >= -\n2.5 && release.revision in [1u]')).toEqual([
            [name('release.revision'), '>=', literal(-2.5)],
            [name('release.revision'), 'in', { list: [literal(1n)] }]
        ])
        expect(sides('release.revision == -9007199254740993')).toEqual([
            [name('release.revision'), '==', literal(-9007199254740993n)]
        ])
        expect(sides('release.url == null && size(release.tag) == release.changes.size()')).toEqual([
            [name('release.url'), '==', literal(null)],
            // What `size()` counts is told, where it is a name.
            [{ call: 'size', of: ['release', 'tag'] }, '==', { call: 'size', of: ['release', 'changes'] }]
        ])
        expect(sides('size(release.tag + "a") > int(release.tag)')).toEqual([
            [{ call: 'size' }, '>', { call: 'int' }]
        ])
        expect(sides('release.changes[0] == release.authors')).toEqual([
            [{ name: ['release', 'changes', 0] }, '==', name('release.authors')]
        ])
    })

    it('knows nothing of what is worked out', () => {
        expect(sides('release.revision + 1 > -release.revision && release.tag == b"a"')).toEqual([
            [other, '>', other],
            [name('release.tag'), '==', other]
        ])
    })

    it('finds them in comprehensions, whose variables hide a namespace', () => {
        expect(sides('release.changedPaths.exists(release, release == "a")')).toEqual([
            [other, '==', literal('a')]
        ])
    })

    it('says nothing of a condition that does not compile', () => {
        expect(comparisonsOf('actor.id == 1', 'rule.when')).toEqual([])
    })
})
