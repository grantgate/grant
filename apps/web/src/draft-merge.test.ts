// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { keyed, keyOf, withKey, withValue } from './draft-document.ts'
import { merge3 } from './draft-merge.ts'
import { withTick } from './notify-entries.ts'

type Item = Record<string, unknown>
type Doc = Record<string, unknown> & { actions: Item[] }

const counter = () => {
    let count = 0
    return () => `k${++count}`
}
/** As the server has it: without the keys. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value))

const original: Doc = {
    title: 'Releases',
    fromALaterGrant: { kept: true },
    actions: [
        { id: 'ota', label: 'Publish', style: 'default', shinyNewSetting: 3 },
        { id: 'native', label: 'Build', style: 'default' }
    ]
}

/** A base as the builder holds it, ours and theirs made from it, and what merging them gives. */
function both(ours: (mine: Doc) => Doc, theirs: (latest: Doc) => Doc) {
    const fresh = counter()
    const base = keyed(original, fresh) as Doc
    const mine = keyed(ours(base), fresh) as Doc
    const out = merge3(base, mine, theirs(plain(original)), fresh)

    return { ...out, mine: out.mine as Doc, result: plain(out.mine as Doc), base }
}
const set = (id: string, patch: Item) => (doc: Doc) => ({
    ...doc,
    actions: doc.actions.map((each) => (each.id === id ? { ...each, ...patch } : each))
})
const without = (id: string) => (doc: Doc) => ({
    ...doc,
    actions: doc.actions.filter((each) => each.id !== id)
})
const turned = (doc: Doc) => ({ ...doc, actions: [...doc.actions].reverse() })
const added = (item: Item) => (doc: Doc) => ({ ...doc, actions: [...doc.actions, item] })
const ids = (doc: Doc) => doc.actions.map((each) => each.id)
const told = (conflicts: { kind: string; name: string }[]) =>
    conflicts.map((each) => `${each.kind} ${each.name}`)

describe('putting ours on a newer document', () => {
    it('keeps what each side changed, unknown fields with it, and says nothing', () => {
        const { result, conflicts } = both(set('ota', { label: 'Ship' }), set('native', { label: 'Compile' }))

        expect(result).toEqual({
            ...original,
            actions: [
                { ...original.actions[0], label: 'Ship' },
                { ...original.actions[1], label: 'Compile' }
            ]
        })
        expect(conflicts).toEqual([])
    })

    it('keeps ours where both changed the same, and tells theirs', () => {
        const { result, conflicts } = both(set('ota', { label: 'Ship' }), set('ota', { label: 'Release' }))

        expect(result.actions[0]?.label).toBe('Ship')
        expect(told(conflicts)).toEqual(['changed actions[ota].label'])
        expect(conflicts[0]?.other).toEqual({ value: 'Release' })
    })

    it('keeps what we changed and they removed, and leaves removed what we removed and they changed', () => {
        const kept = both(set('ota', { label: 'Ship' }), without('ota'))
        expect(ids(kept.result)).toEqual(['ota', 'native'])
        expect(told(kept.conflicts)).toEqual(['they-removed actions[ota]'])

        const gone = both(without('native'), set('native', { label: 'Compile' }))
        expect(ids(gone.result)).toEqual(['ota'])
        expect(told(gone.conflicts)).toEqual(['we-removed actions[native]'])
        expect(gone.conflicts[0]?.other).toMatchObject({ value: { label: 'Compile' } })
    })

    it('takes a removal nobody argued with, and remembers the item for a late edit', () => {
        const { result, conflicts, gone } = both((mine) => mine, without('ota'))

        expect(ids(result)).toEqual(['native'])
        expect(conflicts).toEqual([])
        expect(gone).toMatchObject([{ name: 'actions[ota]', after: [] }])
    })

    it('keeps an order only one side changed, with the new items of the other in their places', () => {
        const qa = { id: 'qa', label: 'QA' }

        expect(ids(both(turned, added(qa)).result)).toEqual(['native', 'qa', 'ota'])
        expect(ids(both(added(qa), turned).result)).toEqual(['native', 'qa', 'ota'])
        expect(both(turned, set('ota', { label: 'X' })).conflicts).toEqual([])
    })

    it('keeps our order where both reordered differently, and tells theirs', () => {
        const three = added({ id: 'qa', label: 'QA' })
        const fresh = counter()
        const base = keyed(three(original), fresh) as Doc
        const [ota, native, qa] = base.actions as [Item, Item, Item]
        const out = merge3(
            base,
            { ...base, actions: [qa, ota, native] },
            plain({ ...base, actions: [native, ota, qa] }),
            fresh
        )

        expect(ids(out.mine as Doc)).toEqual(['qa', 'ota', 'native'])
        expect(out.conflicts).toMatchObject([
            { kind: 'order', name: 'actions', other: { order: [keyOf(native), keyOf(ota), keyOf(qa)] } }
        ])
    })

    const written = (...texts: string[]) => ({
        event: 'release.ready',
        blocks: texts.map((text) => ({ type: 'text', text }))
    })
    const wrote = (card: Item) => (doc: Doc) => ({ ...doc, cards: [card] })

    it('takes whole a card both wrote for the same messages, and never puts their blocks together', () => {
        const { result, conflicts } = both(
            wrote(written('Ship it', 'Notes')),
            wrote(written('Ship it today', 'Notes'))
        )

        expect(result.cards).toEqual([written('Ship it', 'Notes')])
        expect(told(conflicts)).toEqual(['changed cards[release.ready@*:*]'])
        expect(conflicts[0]?.other).toMatchObject({ value: written('Ship it today', 'Notes') })
    })

    it('has one card, and nothing to tell, where both wrote it alike', () => {
        const { result, conflicts } = both(wrote(written('Ship it')), wrote(written('Ship it')))

        expect(result.cards).toEqual([written('Ship it')])
        expect(conflicts).toEqual([])
    })

    it('takes it whole too where it is not known whether our save arrived', () => {
        const fresh = counter()
        const was = keyed(original, fresh) as Doc
        const sent = keyed(wrote(written('Ship it'))(was), fresh) as Doc
        const theirs = plain(wrote(written('Ship it today'))(original))

        const out = merge3(sent, sent, theirs, fresh, { was, sent })
        const unsent = merge3(was, sent, theirs, fresh, { was, sent })

        for (const each of [out, unsent]) {
            expect((plain(each.mine) as Doc).cards).toHaveLength(1)
            expect(((plain(each.mine) as Doc).cards as Item[])[0]?.blocks).toHaveLength(1)
        }
        expect(told(unsent.conflicts)).toEqual(['changed cards[release.ready@*:*]'])
    })

    it('does not put together the unnamed lists of another thing both added under one name', () => {
        const action = (label: string, item: string) => ({
            id: 'deploy',
            label,
            fields: [{ key: label, value: 1 }],
            executor: { kind: 'manual.checklist', config: { items: [{ label: item }] } }
        })
        const { result, conflicts } = both(added(action('Ours', 'Check')), added(action('Theirs', 'Ask')))

        expect(result.actions).toHaveLength(3)
        // What has a name is put together by it, as before.
        expect(result.actions[2]?.fields).toHaveLength(2)
        expect(result.actions[2]?.executor).toEqual(action('Ours', 'Check').executor)
        expect(told(conflicts).toSorted()).toEqual([
            'changed actions[deploy].executor.config.items',
            'changed actions[deploy].label'
        ])
    })

    it('finds our renamed item again in a newer document, where it is still called as before', () => {
        const { result, conflicts } = both(set('ota', { id: 'ship' }), set('ota', { label: 'Release' }))

        expect(result.actions[0]).toMatchObject({ id: 'ship', label: 'Release' })
        expect(result.actions).toHaveLength(2)
        expect(conflicts).toEqual([])
    })

    it('reads their rename as a removal and a new item, and tells of it where we had changed it', () => {
        const { result, conflicts } = both(set('ota', { label: 'Ship' }), set('ota', { id: 'ship' }))

        // Theirs stands where they put it: in front.
        expect(ids(result)).toEqual(['ship', 'ota', 'native'])
        expect(told(conflicts)).toEqual(['they-removed actions[ota]'])
    })

    it('tells, in doubt whether our save arrived, what theirs holds as it was before it', () => {
        const fresh = counter()
        const was = keyed(original, fresh) as Doc
        const sent = keyed(set('ota', { id: 'ship' })(added({ id: 'qa', label: 'QA' })(was)), fresh) as Doc
        const mine = set('ship', { label: 'Ship' })(sent)
        const latest = set('native', { label: 'Compile' })(plain(original))
        const out = merge3(sent, mine, latest, fresh, { was, sent })

        expect(plain(out.mine as Doc).actions).toMatchObject([
            { id: 'ship', label: 'Ship' },
            { id: 'native', label: 'Compile' },
            { id: 'qa' }
        ])
        expect(told(out.conflicts)).toEqual(['changed actions[ship].id', 'they-removed actions[qa]'])
    })

    it('takes an action’s notify whole, in doubt as otherwise', () => {
        const telling = (...channels: string[]) => ({
            notify: [{ events: ['run.started'], channels }]
        })
        const fresh = counter()
        const was = keyed(set('ota', telling('a'))(plain(original)), fresh) as Doc
        const sent = keyed(set('ota', telling('a', 'b'))(was), fresh) as Doc
        const mine = keyed(set('ota', telling('a', 'b', 'c'))(sent), fresh, sent) as Doc
        // Our save arrived or theirs holds the same: what we ticked since stands, without a word.
        const out = merge3(sent, mine, plain(sent), fresh, { was, sent })

        expect(plain(out.mine as Doc).actions[0]?.notify).toEqual(telling('a', 'b', 'c').notify)
        expect(out.conflicts).toEqual([])
    })

    it('reads a notify ticked and unticked again as no change of ours, after another edit', () => {
        const telling = (...channels: string[]) => ({
            notify: [{ events: ['run.started'], channels }]
        })
        const fresh = counter()
        const base = keyed(set('ota', telling('a'))(plain(original)), fresh) as Doc
        let mine = set('ota', { label: 'Ship' })(base)
        const put = (value: unknown[]) => {
            const action = mine.actions.find((each) => each.id === 'ota') as Item
            mine = keyed(
                withValue(mine, ['actions', { key: keyOf(action) as string }, 'notify'], value),
                fresh,
                mine
            ) as Doc
        }
        const notify = () => (mine.actions.find((each) => each.id === 'ota') as Item).notify as unknown[]
        put(withTick(notify(), 'run.started', 'b', true))
        put(withTick(notify(), 'run.started', 'b', false))
        const out = merge3(base, mine, set('ota', telling('a', 'b'))(plain(original)), fresh)

        expect(plain(out.mine as Doc).actions[0]).toMatchObject({
            label: 'Ship',
            notify: telling('a', 'b').notify
        })
        expect(out.conflicts).toEqual([])
    })

    it('reads a re-keyed notify as no change of ours, also in doubt', () => {
        const telling = (...channels: string[]) => ({
            notify: [{ events: ['run.started'], channels }]
        })
        const fresh = counter()
        const was = keyed(set('ota', telling('a'))(plain(original)), fresh) as Doc
        const sent = keyed(set('ota', telling('a', 'b'))(was), fresh, was) as Doc
        const mine = {
            ...sent,
            actions: sent.actions.map((each) =>
                each.id === 'ota'
                    ? {
                          ...each,
                          notify: (each.notify as object[]).map((entry) => withKey(entry, fresh()))
                      }
                    : each
            )
        } as Doc
        const latest = set('ota', telling('a', 'b', 'c'))(plain(sent))
        const out = merge3(sent, mine, latest, fresh, { was, sent })

        expect(plain(out.mine as Doc).actions[0]?.notify).toEqual(telling('a', 'b', 'c').notify)
        expect(out.conflicts).toEqual([])
    })

    it('knows an item both renamed alike for one', () => {
        const rename = set('ota', { id: 'ship' })
        const { result, conflicts } = both(rename, (latest) =>
            set('native', { label: 'Compile' })(rename(latest))
        )

        expect(ids(result)).toEqual(['ship', 'native'])
        expect(conflicts).toEqual([])
    })

    it('does not add twice what both added alike', () => {
        const qa = { id: 'qa', label: 'QA' }

        expect(ids(both(added(qa), added(qa)).result)).toEqual(['ota', 'native', 'qa'])
    })

    it('makes one item of what both added under one name, and tells where they differ', () => {
        const { result, conflicts } = both(
            added({ id: 'qa', label: 'Ours', style: 'default' }),
            added({ id: 'qa', label: 'Theirs', tone: 'quiet' })
        )

        expect(ids(result)).toEqual(['ota', 'native', 'qa'])
        expect(result.actions[2]).toEqual({ id: 'qa', label: 'Ours', style: 'default', tone: 'quiet' })
        expect(told(conflicts)).toEqual(['changed actions[qa].label'])
    })

    it('makes one item of what both renamed to one name, and tells where they differ', () => {
        const { result, conflicts } = both(
            set('ota', { id: 'ship', label: 'Ours' }),
            set('ota', { id: 'ship', label: 'Theirs' })
        )

        expect(ids(result)).toEqual(['ship', 'native'])
        expect(told(conflicts)).toEqual(['changed actions[ship].label'])
    })

    it('takes a field set to nothing for one that is not there', () => {
        const without = (mine: Doc) => ({
            ...mine,
            actions: mine.actions.map((each) => {
                if (each.id !== 'ota') return each
                const { shinyNewSetting: _, ...left } = each
                return { ...left, tone: undefined }
            })
        })
        const { result, conflicts } = both(without, set('native', { label: 'Compile' }))

        expect(result.actions[0]).toEqual({ id: 'ota', label: 'Publish', style: 'default' })
        expect(conflicts).toEqual([])
    })

    it('names an item with no name by where it stood', () => {
        const fresh = counter()
        const base = keyed({ blocks: [{ text: 'a' }, { text: 'b' }] }, fresh) as { blocks: Item[] }
        const mine = withValue(base, ['blocks', { key: keyOf(base.blocks[1]) as string }], undefined)
        const out = merge3(base, mine, { blocks: [{ text: 'a' }, { text: 'B' }] }, fresh)

        expect(told(out.conflicts)).toEqual(['we-removed blocks[1]'])
    })

    it('finds items that have no name by what they say, and then by their place', () => {
        const fresh = counter()
        const texts = (...all: string[]) => ({ blocks: all.map((text) => ({ type: 'text', text })) })
        const base = keyed(texts('a', 'b'), fresh) as { blocks: Item[] }
        const second = { key: keyOf(base.blocks[1]) as string }
        const mine = withValue(base, ['blocks', second, 'text'], 'B')
        const out = merge3(base, mine, texts('new', 'a', 'b'), fresh)

        expect(plain(out.mine)).toEqual(texts('new', 'a', 'B'))
    })
})

describe('items that are called nothing', () => {
    const text = (said: string) => ({ type: 'text', text: said })
    const button = { type: 'button', to: 'run' }
    const merged = (base: object[], mine: (blocks: object[]) => object[], latest: object[]) => {
        const fresh = counter()
        const held = keyed({ blocks: base }, fresh) as { blocks: object[] }
        const ours = keyed({ blocks: mine(held.blocks) }, fresh, held)
        const out = merge3(held, ours, { blocks: latest }, fresh)
        return { blocks: plain(out.mine as { blocks: unknown }).blocks, told: told(out.conflicts) }
    }

    it('are not taken for one another across types', () => {
        const out = merged([text('a')], ([only]) => [{ ...only, text: 'mine' }], [button])

        expect(out.blocks).toEqual(expect.arrayContaining([text('mine'), button]))
        expect(out.blocks).toHaveLength(2)
        expect(out.told).toEqual(['they-removed blocks[0]'])
    })

    it('are not paired by their order where the list is longer or shorter', () => {
        const out = merged([text('a'), text('b')], ([a, b]) => [{ ...a, text: 'mine' }, b as object], [
            text('theirs')
        ])

        expect(out.blocks).toEqual(expect.arrayContaining([text('mine'), text('theirs')]))
        expect(out.blocks).toHaveLength(2)
    })

    it('are paired although a block of another type was added elsewhere', () => {
        const image = { type: 'image', url: 'u', alt: 'a' }
        const out = merged([text('a')], ([only]) => [{ ...only, text: 'mine' }], [text('theirs'), image])

        expect(out.blocks).toEqual(expect.arrayContaining([text('mine'), image]))
        expect(out.blocks).toHaveLength(2)
        expect(out.told).toEqual(['changed blocks[0].text'])
    })

    it.each(['type', 'kind', 'op'])('are told apart by their %s', (field) => {
        const [one, other] = [
            { [field]: 'one', to: 'a' },
            { [field]: 'other', to: 'b' }
        ]
        const out = merged([one], ([only]) => [{ ...only, to: 'mine' }], [other])

        expect(out.blocks).toHaveLength(2)
        expect(out.told).toEqual(['they-removed blocks[0]'])
    })

    it('are paired by their order among those of their type where none was added or removed', () => {
        const out = merged(
            [text('a'), button],
            ([a, b]) => [{ ...a, text: 'mine' }, b as object],
            // Both changed by them, and the other way round: neither is found by what it says.
            [{ ...button, to: 'docs' }, text('theirs')]
        )

        expect(out.blocks).toEqual(expect.arrayContaining([text('mine'), { ...button, to: 'docs' }]))
        expect(out.blocks).toHaveLength(2)
    })
})
