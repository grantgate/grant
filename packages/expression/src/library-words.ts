// SPDX-License-Identifier: Apache-2.0
// The sentences of the CEL library that Grant names, so that a page can say them in another language. Each is
// known by its whole shape: one that the library words otherwise is left as it wrote it.

import { said, type Words } from '@grantgate/words'

type Named = (message: string, found: string[]) => Words

/**
 * A longer message repeats a long value, which is cut from what is shown, and the words with it (cel.ts). It
 * is not read at all, so that a value a run holds cannot make this slow.
 */
const LONGEST = 1024

/** The token the library names where the text simply stops. */
const endOf = (token: string) => (token === 'EOF' ? ('yes' as const) : ('no' as const))

const SHAPES: [RegExp, Named][] = [
    [
        /^Unexpected token: (\w+)$/,
        (message, [token = '']) =>
            said('EXP-101.token', { params: { token, end: endOf(token) }, message }).words
    ],
    [
        /^Expected (\w+), got (\w+)$/,
        (message, [expected = '', got = '']) =>
            said('EXP-101.expected', { params: { expected, got, end: endOf(got) }, message }).words
    ],
    [
        /^Unexpected character: '?(.+?)'?$/,
        (message, [found = '']) => said('EXP-100.character', { params: { found }, message }).words
    ],
    [
        /^Newlines not allowed in single-quoted strings$/,
        (message) => said('EXP-100.newline', { message }).words
    ],
    [
        /^(?:Invalid (?:Unicode escape|Unicode surrogate|hex escape|escape sequence)|Octal escape out of range): (.+)$/,
        (message, [written = '']) => said('EXP-100.escape', { params: { escape: written }, message }).words
    ],
    [
        /^Invalid (?:number|integer|hex integer): (.+)$/,
        (message, [value = '']) => said('EXP-100.number', { params: { value }, message }).words
    ],
    [/^Invalid exponent$/, (message) => said('EXP-100.exponent', { message }).words],
    [
        /^Reserved identifier: (\w+)$/,
        (message, [name = '']) => said('EXP-100.reserved', { params: { name }, message }).words
    ],
    [
        /^(\w+\([^()]*\)) invalid predicate iteration variable$/,
        (message, [macro = '']) => said('EXP-100.iteration', { params: { macro }, message }).words
    ],
    [/^Unterminated string$/, (message) => said('EXP-102.string', { message }).words],
    [/^Unterminated triple-quoted string$/, (message) => said('EXP-102.triple', { message }).words],
    [
        /^Unknown variable: (.+)$/,
        (message, [name = '']) => said('EXP-120.variable', { params: { name }, message }).words
    ],
    [
        /^Ternary condition must be bool, got '(.+)'$/,
        (message, [type = '']) => said('EXP-120.ternary_condition', { params: { type }, message }).words
    ],
    [
        /^Ternary branches must have the same type, got '(.+)' and '(.+)'$/,
        (message, [first = '', second = '']) =>
            said('EXP-120.ternary_branches', { params: { first, second }, message }).words
    ],
    [
        /^(\w+\([^()]*\)) (?:filter )?predicate must return bool, got '(.+)'$/,
        (message, [macro = '', type = '']) =>
            said('EXP-120.predicate', { params: { macro, type }, message }).words
    ],
    [
        /^List elements must have the same type, expected type '(.+)' but found '(.+)'$/,
        (message, [expected = '', found = '']) =>
            said('EXP-120.elements', { params: { expected, found }, message }).words
    ],
    [
        /^Map key uses wrong type, expected type '(.+)' but found '(.+)'$/,
        (message, [expected = '', found = '']) =>
            said('EXP-120.map_keys', { params: { expected, found }, message }).words
    ],
    [
        /^Map value uses wrong type, expected type '(.+)' but found '(.+)'$/,
        (message, [expected = '', found = '']) =>
            said('EXP-120.map_values', { params: { expected, found }, message }).words
    ],
    [
        /^Logical operator requires bool operands, got '(.+)'$/,
        (message, [type = '']) => said('EXP-120.logical', { params: { type }, message }).words
    ],
    [
        /^Cannot index type '(.+)' with type '(.+)'$/,
        (message, [type = '', key = '']) =>
            said('EXP-120.index_with', { params: { type, key }, message }).words
    ],
    [
        /^Cannot index type '([^']+)'$/,
        (message, [type = '']) => said('EXP-120.index', { params: { type }, message }).words
    ],
    [
        /^List index must be int, got '(.+)'$/,
        (message, [type = '']) => said('EXP-120.list_index', { params: { type }, message }).words
    ],
    [
        /^Expression of type '(.+)' cannot be range of a comprehension \(must be list, map, or dynamic\)\.$/,
        (message, [type = '']) => said('EXP-120.range', { params: { type }, message }).words
    ],
    [
        /^no such overload: (.+)$/,
        (message, [what = '']) => said('EXP-121.overload', { params: { what }, message }).words
    ],
    [
        /^found no matching overload for '(.+)'$/,
        (message, [call = '']) => said('EXP-121.call', { params: { call }, message }).words
    ],
    [
        /^Exceeded (\w+) \((\d+)\)$/,
        (message, [limit = '', max = '']) => said('EXP-141.limit', { params: { limit, max }, message }).words
    ],
    [
        /^No such key: index out of bounds, index (-?\d+(?:\.\d+)?) (?:>= size (?:\d+|undefined)|< 0)$/,
        (message, [index = '']) => said('EXP-202.index', { params: { index }, message }).words
    ],
    [
        /^No such key: (.+)$/,
        (message, [name = '']) => said('EXP-200.key', { params: { name }, message }).words
    ],
    [
        /^bool\(\) conversion error: invalid string value "(.*)"$/s,
        (message, [value = '']) => said('EXP-200.bool', { params: { value }, message }).words
    ],
    [/^division by zero$/, (message) => said('EXP-201.divide', { message }).words],
    [/^modulo by zero$/, (message) => said('EXP-201.modulo', { message }).words],
    [
        /^integer overflow: (-?\d+…?)$/,
        (message, [value = '']) => said('EXP-206.value', { params: { value }, message }).words
    ],
    [/^Unsigned integer overflow$/, (message) => said('EXP-206.unsigned', { message }).words],
    [
        /^(int|uint)\(\) type error: (?:unsigned )?integer overflow$/,
        (message, [name = '']) =>
            name === 'int'
                ? said('EXP-206.integer', { params: { name }, message }).words
                : said('EXP-206.uint', { message }).words
    ]
]

/** `message` with what names it, where it has a shape Grant knows. */
export function libraryWords(message: string): { message: string; words?: Words } {
    if (message.length > LONGEST) return { message }

    for (const [shape, named] of SHAPES) {
        const found = shape.exec(message)

        if (found) return { message, words: named(message, found.slice(1)) }
    }

    return { message }
}
