// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { keyed, keyOf, valueAt, withValue } from './draft-document.ts'

const counter = () => {
    let count = 0
    return () => `k${++count}`
}
type List = { actions: { id: string; label?: string }[] }
const keysOf = (document: unknown) => (document as List).actions.map(keyOf)

describe('keys of list items', () => {
    const fresh = counter()
    const document = keyed({ actions: [{ id: 'ota' }, { id: 'ota' }] }, fresh) as List

    it('gives each item one of its own, keeps it, and leaves it out of what is sent', () => {
        expect(keysOf(document)).toEqual(['k1', 'k2'])
        expect(keysOf(keyed(document, fresh))).toEqual(['k1', 'k2'])
        expect(JSON.stringify(document)).toBe('{"actions":[{"id":"ota"},{"id":"ota"}]}')
    })

    it('gives a copy of an item a key of its own', () => {
        const [first] = document.actions
        const copied = keyed({ actions: [first, { ...first, id: 'copy' }] }, fresh)

        expect(keysOf(copied)).toEqual(['k1', 'k3'])
    })

    it('changes one item of two called the same, and puts one back where it stood', () => {
        const second = { key: keyOf(document.actions[1]) as string }
        const named = withValue(document, ['actions', second, 'label'], 'Second')

        expect(valueAt(named, ['actions', second, 'label'])).toBe('Second')
        expect((named as List).actions[0]).toBe(document.actions[0])

        const without = withValue(named, ['actions', second], undefined)
        const back = withValue(without, ['actions', second], { id: 'back' }, [])
        expect(keysOf(back)).toEqual(['k2', 'k1'])
        // Nothing is made inside an item that is not there.
        expect(withValue(without, ['actions', second, 'label'], 'x')).toEqual(without)
    })
})

describe('keys through a copy and a way back', () => {
    type Nested = { actions: { id: string; inputs: { key: string }[] }[] }
    const inputKeys = (document: unknown) => (document as Nested).actions.map((each) => keyOf(each.inputs[0]))

    it.each(['behind', 'in front of'])('gives a copy put %s its item new keys all the way down', (where) => {
        const fresh = counter()
        const before = keyed({ actions: [{ id: 'ota', inputs: [{ key: 'ref' }] }] }, fresh) as Nested
        const [first] = before.actions as [Nested['actions'][number]]
        const copy = { ...first, id: 'copy' }
        const list = where === 'behind' ? [first, copy] : [copy, first]
        const after = keyed({ actions: list }, fresh, before) as Nested
        const at = list.indexOf(first)

        expect(keyOf(after.actions[at])).toBe(keyOf(first))
        expect(inputKeys(after)[at]).toBe(keyOf(first.inputs[0]))
        expect(new Set([...keysOf(after), ...inputKeys(after)]).size).toBe(4)
    })

    it('keeps a key with an item that is changed, or moved to another list', () => {
        const fresh = counter()
        const before = keyed({ a: [{ id: 'x' }, { id: 'y' }], b: [] }, fresh) as { a: object[]; b: object[] }
        const [x, y] = before.a as [object, object]
        const after = keyed({ a: [{ ...x, label: 'X' }], b: [y] }, fresh, before) as typeof before

        expect([keyOf(after.a[0]), keyOf(after.b[0])]).toEqual([keyOf(x), keyOf(y)])
    })

    it('puts one back behind the nearest of those before it that is still there', () => {
        const fresh = counter()
        const document = keyed({ actions: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }, fresh) as List
        const [a, b, c] = keysOf(document) as [string, string, string]
        const only = withValue(
            withValue(document, ['actions', { key: a }], undefined),
            ['actions', { key: b }],
            undefined
        )

        expect(keysOf(withValue(only, ['actions', { key: b }], { id: 'b' }, [a]))).toEqual([b, c])
        expect(keysOf(withValue(document, ['actions', { key: 'new' }], { id: 'n' }, [a, 'gone']))).toEqual([
            a,
            'new',
            b,
            c
        ])
    })
})

describe('items written without keys', () => {
    type Written = { actions: Record<string, unknown>[] }

    it('take those of their match in that list: the same content, else the same name', () => {
        const fresh = counter()
        const before = keyed(
            { actions: [{ id: 'a' }, { id: 'b', inputs: [{ key: 'ref' }] }, { text: 'hello' }] },
            fresh
        ) as Written
        const [a, b, hello] = keysOf(before)
        const written = JSON.parse(JSON.stringify(before)) as Written
        type Item = Written['actions'][number]
        const [first, second, third] = written.actions as [Item, Item, Item]
        written.actions = [second, { ...first, label: 'A' }, third, { id: 'new' }, { ...third }]
        const after = keyed(written, fresh, before) as Written

        expect(keysOf(after).slice(0, 3)).toEqual([b, a, hello])
        expect(new Set(keysOf(after)).size).toBe(5)
        const inputs = (of: Written, at: number) => keyOf(((of.actions[at]?.inputs ?? []) as object[])[0])
        expect(inputs(after, 0)).toBe(inputs(before, 1))
    })

    it('take none that an item still holds', () => {
        const fresh = counter()
        const before = keyed({ actions: [{ id: 'a' }] }, fresh) as Written
        const after = keyed({ actions: [{ id: 'a' }, before.actions[0]] }, fresh, before)

        expect(keysOf(after)).toEqual(['k2', 'k1'])
    })
})

describe('removing what is not there', () => {
    it('leaves a document as it is where the parent is no object or list', () => {
        const document = { guards: null, actions: 'none' }

        expect(withValue(document, ['guards', 'only'], undefined)).toEqual(document)
        expect(withValue(document, ['actions', { key: 'k1' }], undefined)).toEqual(document)
        expect(withValue(null, ['only'], undefined)).toBeNull()
    })
})

describe('writing what does not fit', () => {
    const document = { actions: [{ id: 'a' }], title: 'T', guards: { only: 1 }, empty: null }

    it('leaves a list, a word or an object as it is', () => {
        expect(withValue(document, ['actions', 'first'], 1)).toEqual(document)
        expect(withValue(document, ['title', 'first'], 1)).toEqual(document)
        expect(withValue(document, ['guards', { key: 'k1' }], { id: 'n' }, [])).toEqual(document)
        const plain = { see: ['also'] }
        expect(withValue(plain, ['see', { key: 'k1' }], { id: 'n' }, [])).toEqual(plain)
    })

    it('makes what is written into where there is nothing', () => {
        expect(withValue(document, ['empty', 'first'], 1)).toMatchObject({ empty: { first: 1 } })
        expect(withValue(document, ['other', { key: 'k1' }], { id: 'n' }, [])).toMatchObject({
            other: [{ id: 'n' }]
        })
    })
})
