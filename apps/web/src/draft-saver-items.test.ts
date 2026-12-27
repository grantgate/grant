// SPDX-License-Identifier: Apache-2.0
// Items as others remove, put back and reshape them, or as the person writes them whole, and what is said of
// an edit to one that is not there.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { keyOf, valueAt } from './draft-document.ts'
import {
    action,
    actions,
    type Doc,
    list,
    names,
    pass,
    plain,
    published,
    read,
    refusal,
    saved,
    server,
    start,
    theirs
} from './draft-saver.fixtures.ts'
import type { DraftSaver } from './draft-saver.ts'

beforeEach(() => {
    vi.useFakeTimers()
})
afterEach(() => {
    vi.useRealTimers()
})

type Server = ReturnType<typeof server>

const item = (saver: DraftSaver, id = 'ota') => ['actions', action(saver, id)] as const

/** A saver that has seen them remove `ota`, with the path it had. */
async function removed() {
    const at = await saved()
    const gone = item(at.saver)
    theirs(at.from, (now) => ({ actions: now.actions.slice(1) }))
    await read(at.saver, at.from)
    return { ...at, gone }
}
const putBack = (from: Server, change: object = {}) =>
    theirs(from, (now) => ({ actions: [{ ...published.actions[0], ...change }, ...now.actions] }))

describe('an item they removed that comes back', () => {
    it('keeps its own key, and offers on it what had been typed into the removed one', async () => {
        const { from, saver, gone } = await removed()
        saver.edit([...gone, 'label'], 'Ship')
        expect(names(saver)).toEqual(['gone actions[ota]'])

        // Only the label was typed: that they put back another style is theirs to say.
        putBack(from, { style: 'primary' })
        await read(saver, from)
        expect(names(saver)).toEqual(['changed actions[ota].label'])
        expect(actions(saver.state.document)[0]).toMatchObject({ id: 'ota', label: 'Publish' })

        saver.take(saver.state.conflicts[0] as never)
        await pass()
        expect(actions(from.document)).toMatchObject([{ label: 'Ship' }, { label: 'Build' }])
    })

    it('keeps that offer, which is of our text, while they change the same field again', async () => {
        const { from, saver, gone } = await removed()
        saver.edit([...gone, 'label'], 'Ship')
        putBack(from)
        await read(saver, from)
        theirs(from, (now) => ({ actions: now.actions.map((each) => ({ ...each, label: 'Theirs' })) }))
        await read(saver, from)

        expect(saver.state.conflicts).toMatchObject([
            { name: 'actions[ota].label', other: { value: 'Ship' } }
        ])
    })

    it.each([
        ['nothing was typed', null, false, {}],
        ['what was typed reads as what they put back', 'Ship', false, { label: 'Ship' }],
        ['the person dismissed the offer', 'Ship', true, {}]
    ])('offers nothing where %s', async (_, typed, dismissed, change) => {
        const { from, saver, gone } = await removed()
        if (typed) saver.edit([...gone, 'label'], typed)
        if (dismissed) saver.dismiss(saver.state.conflicts[0] as never)
        putBack(from, change)
        await read(saver, from)

        expect(names(saver)).toEqual([])
    })

    it.each([
        [
            'added',
            (saver: DraftSaver) => saver.edit(['actions'], [...list(saver), { id: 'ota', label: 'New' }])
        ],
        ['renamed', (saver: DraftSaver) => saver.edit([...item(saver, 'native'), 'id'], 'ota')]
    ])('is not one the person %s under that name, which keeps its key', async (_, make) => {
        const { from, saver, gone } = await removed()
        saver.edit([...gone, 'label'], 'Ship')
        make(saver)
        const made = item(saver)
        theirs(from, () => ({ title: 'Theirs' }))
        await read(saver, from)
        expect(names(saver)).toEqual(['gone actions[ota]'])

        expect(saver.edit([...made, 'label'], 'Newer', 'choice')).toBeUndefined()
        await pass(1000)
        expect(actions(from.document).find((each) => each.id === 'ota')).toMatchObject({ label: 'Newer' })

        // Saved, it is the server's too, and still did not arrive from there.
        theirs(from, () => ({ title: 'Theirs again' }))
        await read(saver, from)
        expect(names(saver)).toEqual(['gone actions[ota]'])
    })

    it.each([
        ['an object', { a: 1 }],
        ['a sentence', 'none']
    ])('is not looked for in a list they turned into %s', async (_, turned) => {
        const from = server({ body: [{ a: 1 }] })
        from.write({ body: [{ a: 1 }] })
        const { saver } = start(from)
        from.write({ body: turned })
        await read(saver, from)

        expect(plain(saver.state.document)).toEqual({ body: turned })
        saver.edit(['title'], 'Goes on', 'choice')
        await pass()
        expect(from.document).toEqual({ body: turned, title: 'Goes on' })
    })

    it('has what is added to a removed item put where it was to go', async () => {
        const start_ = { actions: [{ id: 'ota', steps: [{ id: 'a' }, { id: 'b' }] }, { id: 'native' }] }
        const from = server(start_)
        from.write(start_)
        const { saver } = start(from)
        const gone = item(saver)
        const [a] = valueAt(saver.state.document, [...gone, 'steps']) as object[]
        theirs(from, (now) => ({ actions: now.actions.slice(1) }))
        await read(saver, from)

        saver.edit([...gone, 'steps', { key: 'c' }], { id: 'c' }, 'choice', [keyOf(a) as string])
        saver.take(saver.state.conflicts[0] as never)
        await pass()
        expect(actions(from.document)[0]).toEqual({
            id: 'ota',
            steps: [{ id: 'a' }, { id: 'c' }, { id: 'b' }]
        })
    })
})

describe('a list or a document written whole, as plain JSON', () => {
    it('takes items written anew as they were for the same items', async () => {
        const { from, saver } = await saved()
        const puts = from.puts.length
        saver.edit(['actions'], plain(list(saver)), 'choice')
        await pass()
        expect(from.puts).toHaveLength(puts)

        theirs(from, (now) => ({ actions: now.actions.map((each) => ({ ...each, style: 'primary' })) }))
        await read(saver, from)
        expect(names(saver)).toEqual([])
        expect(actions(saver.state.document)).toMatchObject([{ style: 'primary' }, { style: 'primary' }])
    })

    it.each([
        ['the list', (saver: DraftSaver, doc: Doc) => saver.edit(['actions'], doc.actions, 'choice')],
        ['the whole document', (saver: DraftSaver, doc: Doc) => saver.edit([], doc, 'choice')]
    ])('keeps its items, so that theirs are merged with it: %s', async (_, write) => {
        const { from, saver } = await saved()
        theirs(from, (now) => ({ actions: now.actions.map((each) => ({ ...each, style: 'primary' })) }))
        const written = plain(saver.state.document) as Doc
        ;(written.actions[0] as Doc).label = 'Ship'
        write(saver, written)
        await pass()

        expect(actions(from.document)).toEqual([
            { id: 'ota', label: 'Ship', style: 'primary' },
            { id: 'native', label: 'Build', style: 'primary' }
        ])
        expect(names(saver)).toEqual([])
    })
})

describe('an edit to an item that is not there', () => {
    const lost = /not in the draft any more/

    it('is said to be not taken', async () => {
        const { saver } = await saved()

        expect(saver.edit(['actions', { key: 'nobody' }, 'label'], 'x')).toMatch(lost)
        expect(saver.edit(['actions', { key: 'nobody' }], { id: 'x' })).toMatch(lost)
    })

    it('is said to be kept where someone else removed it', async () => {
        const { saver, gone } = await removed()

        expect(saver.edit([...gone, 'label'], 'Ship')).toMatch(/Someone else removed/)
    })

    it.each([
        ['on its own', (saver: DraftSaver) => saver.edit(item(saver, 'native'), undefined, 'choice')],
        ['with the list written', (saver: DraftSaver) => saver.edit(['actions'], [list(saver)[0]], 'choice')]
    ])('goes without a word where we removed it %s', async (_, remove) => {
        const { saver } = await saved()
        const native = item(saver, 'native')
        remove(saver)

        expect(saver.edit([...native, 'label'], 'x')).toBeUndefined()
    })

    it('keeps the keys of what is still there, or there again, through a drop', async () => {
        const { from, saver } = await saved()
        const [ota, native] = [item(saver), item(saver, 'native')]
        saver.edit([...ota, 'id'], 'ship')
        saver.edit(native, undefined)
        theirs(from, (now) => ({ actions: now.actions.map((each) => ({ ...each, style: 'primary' })) }))
        await saver.drop()

        expect([item(saver), item(saver, 'native')]).toEqual([ota, native])
        expect(saver.edit([...native, 'label'], 'Back', 'choice')).toBeUndefined()
        await pass()
        expect(actions(from.document)[1]).toMatchObject({ label: 'Back' })
    })
})

describe('a retry while the server asked to wait', () => {
    it('is made when the server’s wait ends, not when a longer back-off would', async () => {
        const { from, saver } = start()
        from.offline = true
        saver.edit(['title'], 'Mine', 'choice')
        await pass()
        await pass(2000)
        await pass(5000)
        from.offline = false
        from.refuse = refusal(429, 'rate_limited', 1)
        await pass(15_000)
        const puts = from.puts.length

        void saver.retry()
        await pass(999)
        expect(from.puts).toHaveLength(puts)
        await pass(1)
        expect(saver.state.status).toBe('saved')
    })
})
