// SPDX-License-Identifier: Apache-2.0
// Each sentence is the library's own, met by compiling and evaluating: an upgrade that words one otherwise
// fails here.

import { untold } from '@grantgate/words/testing'
import { describe, expect, it, vi } from 'vitest'
import { compileCel, evaluateCel } from './cel.ts'
import type { Issue } from './issues.ts'
import { libraryWords } from './library-words.ts'

const activation = {
    release: { tag: 'v1', fields: {}, changes: [{ title: 'a' }] },
    project: {},
    environment: { id: 'production' },
    now: new Date(0)
}

function refused(source: string): Issue {
    const { program, issues } = compileCel(source, 'rule.when')

    if (issues[0]) return issues[0]

    return evaluateCel(program as NonNullable<typeof program>, activation).error as Issue
}

const CASES: [string, string, Record<string, string>?][] = [
    ['release.tag &', 'EXP-100.character', { found: '&' }],
    ['a b', 'EXP-100.character', { found: 'b' }],
    ["'a\nb'", 'EXP-100.newline'],
    ['"\\q" == ""', 'EXP-100.escape', { escape: '\\q' }],
    ['0x == 1', 'EXP-100.number', { value: '0x' }],
    ['1e == 1', 'EXP-100.exponent'],
    ['as', 'EXP-100.reserved', { name: 'as' }],
    ['release.changes.all(1, true)', 'EXP-100.iteration', { macro: 'all(var, predicate)' }],
    [')', 'EXP-101.token', { token: 'RPAREN', end: 'no' }],
    ['1 +', 'EXP-101.token', { token: 'EOF', end: 'yes' }],
    ['1..2', 'EXP-101.expected', { expected: 'IDENTIFIER', got: 'DOT', end: 'no' }],
    ['true ? 1', 'EXP-101.expected', { expected: 'COLON', got: 'EOF', end: 'yes' }],
    ['"abc', 'EXP-102.string'],
    ['"""abc', 'EXP-102.triple'],
    ['release.changes.map(x)', 'EXP-120.variable', { name: 'x' }],
    ['1 ? true : false', 'EXP-120.ternary_condition', { type: 'int' }],
    ['true ? 1 : "a"', 'EXP-120.ternary_branches', { first: 'int', second: 'string' }],
    ['release.changes.all(c, 1)', 'EXP-120.predicate', { macro: 'all(var, predicate)', type: 'int' }],
    ['[1, "a"] == []', 'EXP-120.elements', { expected: 'int', found: 'string' }],
    ['{"a": 1, 2: 3} == {}', 'EXP-120.map_keys', { expected: 'string', found: 'int' }],
    ['{"a": 1, "b": "c"} == {}', 'EXP-120.map_values', { expected: 'int', found: 'string' }],
    ['1 && true', 'EXP-120.logical', { type: 'int' }],
    ['1.foo == 1', 'EXP-120.index', { type: 'int' }],
    ['[1, 2]["a"] == 1', 'EXP-120.list_index', { type: 'string' }],
    ['release.tag.size().all(x, x > 0)', 'EXP-120.range', { type: 'int' }],
    ['!1', 'EXP-121.overload', { what: '!int' }],
    ['size(1) == 1', 'EXP-121.call', { call: 'size(int)' }],
    [Array.from({ length: 300 }, () => 'true').join('&&'), 'EXP-141.limit', { limit: 'maxAstNodes' }],
    ['bool("x")', 'EXP-200.bool', { value: 'x' }],
    ['release.fields.x == 1', 'EXP-200.key', { name: 'x' }],
    ['1 / 0 == 1', 'EXP-201.divide'],
    ['1 % 0 == 1', 'EXP-201.modulo'],
    ['release.changes[5].title == ""', 'EXP-202.index', { index: '5' }],
    // The library knows no size of an empty list.
    ['[][0] == 1', 'EXP-202.index', { index: '0' }],
    ['9223372036854775807 + 1 == 0', 'EXP-206.value', { value: '9223372036854775808' }],
    ['1u - 2u == 0u', 'EXP-206.unsigned']
]

describe('the library’s sentences', () => {
    const cases = CASES.map(([source, id, params]) => ({ source, id, params }))

    it.each(cases)('names $id', ({ source, id, params }) => {
        const found = refused(source)

        expect(found.words).toEqual(params ? { id, params: expect.objectContaining(params) } : { id })
        expect(untold(found)).toEqual([])
    })

    // Shapes no condition of Grant's reaches: an object type, and the library's own conversions.
    it.each([
        ["Cannot index type 'Release' with type 'int'", 'EXP-120.index_with'],
        ['Unterminated string literal', undefined],
        ['int() type error: integer overflow', 'EXP-206.integer'],
        ['uint() type error: unsigned integer overflow', 'EXP-206.uint']
    ])('knows %j by its whole shape only', (message, id) => {
        expect(libraryWords(message).words?.id).toBe(id)
        expect(libraryWords(message).message).toBe(message)
    })

    // A key of a map is often a value a run holds, and the library repeats it.
    it.each([
        'index out of bounds, index 5 x',
        'x invalid predicate iteration variable',
        "all(a) predicate must return bool, got 'int'"
    ])('takes the key %j for a key, not for a sentence of its own', (tag) => {
        const { program } = compileCel('{"a": 1}[release.tag] == 1', 'rule.when')
        const { error } = evaluateCel(program as NonNullable<typeof program>, {
            ...activation,
            release: { ...activation.release, tag }
        })

        expect(error?.words).toEqual({ id: 'EXP-200.key', params: { name: tag } })
    })

    it('reads no shape of a message longer than it could show words for', () => {
        const long = `No such key: ${" predicate must return bool, got '".repeat(2000)}`
        const exec = vi.spyOn(RegExp.prototype, 'exec')
        const read = libraryWords(long)
        const steps = exec.mock.calls.length
        exec.mockRestore()

        expect(steps).toBe(0)
        expect(read).toEqual({ message: long })
    })
})
