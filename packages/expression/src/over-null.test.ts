// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { nullRulesOutTrue } from './over-null.ts'

const activation = { event: { a: null, b: 'text', list: [], map: { none: null }, type: 'ready' } }
const ruledOut = (source: string) => nullRulesOutTrue(source, 'routing.when', activation)

describe('a condition the values that are null keep from being true', () => {
    it.each([
        "event.a.field == 'x'",
        "event.a['a key'] == 'x'",
        "event.map.none.field == 'x'",
        "event.a.field.startsWith('x')",
        "'x' in event.a",
        "'x' in event.a.field",
        "event.a.exists(k, k == 'x')",
        'event.a.all(k, false)',
        'has(event.a.field)',
        "event.a.field == 'x' && event.map.missing == 'y'",
        "event.map.missing == 'y' && event.a.field == 'x'",
        "event.a.field == 'x' || event.a.other == 'y'"
    ])('is one: %s', (source) => {
        expect(ruledOut(source)).toBe(true)
    })

    it.each([
        // A null given to a function or an operator is not looked into.
        "event.a.startsWith('x')",
        'event.a > 1',
        'size(event.a) > 0',
        'event.a && event.b',
        'event.b && event.a',
        'event.a in event.b',
        // It can be true by the other side.
        "event.a.field == 'x' || event.map.missing == 'y'",
        "event.map.missing == 'y' || event.a.field == 'x'",
        "event.a == null && event.map.missing == 'y'",
        "(event.a == null || event.a.field == 'x') && event.map.missing == 'y'",
        "!has(event.a.field) && event.map.missing == 'y'",
        "event.a != null && event.a.exists(k, k == 'x') || event.map.missing == 'y'",
        // A variable of a comprehension is not the namespace it is named for.
        "[event.map].exists(event, event.a.field == 'x')",
        // Never true, whatever is null.
        'false',
        "event.a.field == 'x' && false"
    ])('is not one: %s', (source) => {
        expect(ruledOut(source)).toBe(false)
    })
})
