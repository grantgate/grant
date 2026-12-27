// SPDX-License-Identifier: Apache-2.0
// What must not be lost or misplaced: items renamed and removed, drops and waits, and every answer a save can get.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { keyOf, valueAt } from './draft-document.ts'
import type { Conflict } from './draft-merge.ts'
import {
    action,
    actions,
    type Doc,
    gate,
    pass,
    plain,
    published,
    refusal,
    saved,
    server,
    start
} from './draft-saver.fixtures.ts'
import type { DraftSaver, Stored } from './draft-saver.ts'

beforeEach(() => {
    vi.useFakeTimers()
})
afterEach(() => {
    vi.useRealTimers()
})

const label = (saver: DraftSaver, id = 'ota') => ['actions', action(saver, id), 'label'] as const
const rename = (saver: DraftSaver, id: string, to: string) =>
    saver.edit(['actions', action(saver, id), 'id'], to, 'choice')
const offline = new TypeError('Failed to fetch')
describe('items that are renamed, removed and made again', () => {
    it('renames a second item to the first one’s old name, and still finds both', async () => {
        const { from, saver } = start()
        const ota = action(saver, 'ota')
        const native = action(saver, 'native')
        saver.edit(['actions', ota, 'id'], 'ship', 'choice')
        saver.edit(['actions', native, 'id'], 'ota', 'choice')
        saver.edit(['actions', ota, 'label'], 'Ship', 'choice')
        saver.edit(['actions', native, 'label'], 'Compile', 'choice')
        await pass()

        expect(actions(from.document)).toMatchObject([
            { id: 'ship', label: 'Ship' },
            { id: 'ota', label: 'Compile' }
        ])
    })

    it('keeps apart a new item under a renamed one’s old name, over a lost answer', async () => {
        const { from, saver } = start()
        rename(saver, 'ota', 'ship')
        const list = valueAt(saver.state.document, ['actions']) as unknown[]
        from.lose = true
        saver.edit(['actions'], [...list, { id: 'ota', label: 'New' }], 'choice')
        await pass()
        from.write({
            ...from.document,
            actions: from.document.actions.map((each) =>
                each.id === 'ota' ? { ...each, label: 'Theirs' } : each
            )
        })
        saver.edit(label(saver, 'ship'), 'Ship', 'choice')
        await pass(2000)

        expect(actions(from.document)).toMatchObject([
            { id: 'ship', label: 'Ship' },
            { id: 'native' },
            { id: 'ota', label: 'Theirs' }
        ])
        // Theirs was written on top of what had arrived.
        expect(saver.state.conflicts).toEqual([])
    })

    it.each([
        ['cleared and typed anew', ['', 's', 'ship']],
        ['passing through another item’s', ['nativ', 'native', 'native2']]
    ])('keeps one item for a name %s', async (_, typed) => {
        const { from, saver } = start()
        const ota = action(saver, 'ota')
        for (const id of typed) {
            saver.edit(['actions', ota, 'id'], id)
            await pass(800)
        }

        expect(actions(from.document).map((each) => each.id)).toEqual([typed.at(-1), 'native'])
        expect(actions(from.document)[1]).toEqual(published.actions[1])
    })

    it('does not double a new item renamed before its first save landed unanswered', async () => {
        const { from, saver } = start()
        const list = valueAt(saver.state.document, ['actions']) as unknown[]
        from.lose = true
        saver.edit(['actions'], [...list, { id: 'qa', label: 'QA' }], 'choice')
        await pass()
        rename(saver, 'qa', 'qa2')
        await pass(2000)

        expect(actions(from.document).map((each) => each.id)).toEqual(['ota', 'native', 'qa2'])
    })

    it.each([
        ['a second rename', 'ship2', ['ship2', 'native']],
        ['a removal', null, ['native']]
    ])('takes %s after a rename landed unanswered', async (_, to, expected) => {
        const { from, saver } = start()
        from.lose = true
        rename(saver, 'ota', 'ship')
        await pass()
        if (to) rename(saver, 'ship', to)
        else saver.edit(['actions', action(saver, 'ship')], undefined, 'choice')
        await pass(2000)

        expect(actions(from.document).map((each) => each.id)).toEqual(expected)
        expect(saver.state).toMatchObject({ status: 'saved', conflicts: [] })
    })

    it('does not offer back an item we removed again after putting it back', async () => {
        const { from, saver } = await saved()
        const gone = label(saver)
        saver.adopt(from.write({ ...from.document, actions: [from.document.actions[1]] }))
        await pass()
        saver.edit(gone, 'Ship', 'choice')
        saver.take(saver.state.conflicts[0] as never)
        saver.edit(['actions', gone[1]], undefined, 'choice')
        saver.edit(gone, 'Ship it', 'choice')
        await pass()

        expect(saver.state.conflicts).toEqual([])
        expect(actions(from.document).map((each) => each.id)).toEqual(['native'])
    })

    it('does not bring back a removed item that is written whole, late', async () => {
        const { from, saver } = start()
        const item = ['actions', action(saver, 'ota')] as const
        saver.edit(item, undefined, 'choice')
        saver.edit(item, { id: 'ota', label: 'Late' }, 'choice')
        await pass()

        expect(actions(from.document).map((each) => each.id)).toEqual(['native'])
    })

    it('says nothing of a late edit to an item we removed ourselves, saved or not', async () => {
        const { from, saver } = start()
        const late = label(saver)
        saver.edit(['actions', action(saver, 'ota')], undefined, 'choice')
        saver.edit(late, 'Ship')
        await pass(800)
        saver.edit(late, 'Ship it', 'choice')
        await pass()

        expect(saver.state.conflicts).toEqual([])
        expect(actions(from.document).map((each) => each.id)).toEqual(['native'])
    })
})

describe('dropping, reopening and waiting', () => {
    it('gives one answer to a drop asked twice, and keeps everything when it cannot read', async () => {
        const { from, saver } = start()
        saver.edit(['title'], 'Mine')
        from.offline = true

        const first = saver.drop()
        const second = saver.drop()
        expect(second).toBe(first)
        saver.edit(['title'], 'Typed while dropping', 'choice')
        expect(valueAt(saver.state.document, ['title'])).toBe('Mine')
        await expect(first).rejects.toThrow('Failed to fetch')
        expect(saver.state).toMatchObject({ busy: false, unsaved: true })

        from.offline = false
        await pass(60_000)
        expect(from.document.title).toBe('Mine')
    })

    it('takes no edit while it drops, and says so', async () => {
        const { from, saver } = await saved()
        const { held, release } = gate()
        from.holdRead = held

        const dropped = saver.drop()
        await pass()
        expect(saver.state.busy).toBe(true)
        saver.edit(['title'], 'Typed while dropping', 'choice')
        expect(valueAt(saver.state.document, ['title'])).toBe('Draft')

        release()
        await dropped
        expect(saver.state).toMatchObject({ busy: false, status: 'saved' })
    })

    it('stays thrown away when the answer to a save comes after', async () => {
        const { from, saver } = await saved()
        const { held, release } = gate()
        from.holdAnswer = held
        saver.edit(label(saver), 'Ship', 'choice')
        await pass()
        saver.edit(label(saver), 'Ship it', 'choice')
        from.close(false)

        const dropped = saver.drop()
        await pass()
        release()
        await dropped
        await pass(60_000)

        expect(saver.state).toMatchObject({ status: 'saved', held: null, unsaved: false, conflicts: [] })
        expect(plain(saver.state.document)).toEqual(published)
        expect(from.draft).toBeNull()
    })

    it('asks too where the edit is typed while the published one is read after a discard', async () => {
        const { from, saver } = await saved()
        from.close(false)
        const { held, release } = gate()
        from.holdPublished = held
        saver.adopt({ draft: null, document: published, revisionId: 'r-0' })
        await pass()
        saver.edit(label(saver), 'Ship')
        release()
        await pass(60_000)

        expect(saver.state).toMatchObject({ status: 'held', held: 'discarded', unsaved: true })
        expect(from.draft).toBeNull()
    })

    it('opens one draft however often it is asked to reopen', async () => {
        const { from, saver } = await saved()
        from.close(false)
        saver.edit(label(saver), 'Ship', 'choice')
        await pass()

        const first = saver.reopen()
        expect(saver.reopen()).toBe(first)
        await first
        await pass()

        expect(from.puts).toHaveLength(3)
        expect(saver.state.status).toBe('saved')
    })

    it.each([
        ['an edit', async (saver: DraftSaver) => saver.edit(['title'], 'Again', 'choice')],
        ['a flush', (saver: DraftSaver) => saver.flush()],
        ['a retry', (saver: DraftSaver) => saver.retry()],
        ['a drop that fails', async (saver: DraftSaver) => void saver.drop().catch(() => {})]
    ])('waits as long as the server says, whatever %s asks', async (_, asks) => {
        const { from, saver } = start()
        from.refuse = refusal(429, 'rate_limited', 60)
        saver.edit(label(saver), 'Ship', 'choice')
        await pass()

        from.offline = true
        const asked = asks(saver)
        await pass()
        await asked
        from.offline = false
        await pass(59_000)
        expect(from.puts).toHaveLength(1)
        expect(saver.state).toMatchObject({ status: 'failed', retrying: true })

        await pass(1000)
        expect(saver.state.status).toBe('saved')
    })

    it('waits its own time when the server says none', async () => {
        const { from, saver } = start()
        from.refuse = refusal(429, 'rate_limited', 0)
        saver.edit(label(saver), 'Ship', 'choice')
        await pass(1999)
        expect(from.puts).toHaveLength(1)

        await pass(1)
        expect(saver.state.status).toBe('saved')
    })

    it('is saved, not failed, with nothing left to save', async () => {
        const { from, saver } = start()
        from.refuse = refusal(422, 'validation.failed')
        saver.edit(label(saver), 'Ship', 'choice')
        await pass()
        saver.edit(label(saver), 'Publish', 'choice')
        await pass()

        expect(saver.state).toMatchObject({ status: 'saved', unsaved: false })
        expect(from.puts).toHaveLength(1)
    })

    it('writes a value typed back after an answer was lost', async () => {
        const { from, saver } = start()
        from.lose = true
        saver.edit(label(saver), 'Ship', 'choice')
        await pass()
        saver.edit(label(saver), 'Publish')
        from.offline = true
        await pass(2000)
        from.offline = false
        await pass(5000)

        expect(actions(from.document)[0]?.label).toBe('Publish')
        expect(saver.state).toMatchObject({ status: 'saved', conflicts: [] })
    })
})

describe('what is refused, gone or thrown away while the person goes on', () => {
    it('sends the correction typed while a save that is then refused was on its way', async () => {
        const { from, saver } = await saved()
        const { held, release } = gate()
        from.hold = held
        from.refuse = refusal(422, 'validation.failed')
        saver.edit(label(saver), '', 'choice')
        await pass()
        saver.edit(label(saver), 'Ship', 'choice')
        release()
        await pass()

        expect(actions(from.document)[0]).toMatchObject({ label: 'Ship' })
        expect(saver.state).toMatchObject({ status: 'saved', error: null })
    })

    it.each([false, true])('a draft opened after ours was closed (published: %s)', async (wasPublished) => {
        const { from, saver } = await saved()
        saver.edit(label(saver), 'Ship')
        from.close(wasPublished)
        from.write({ ...published, title: 'Another' })
        await pass(800)

        // Published, our changes go on; thrown away, the person is asked first.
        expect(saver.state.held).toBe(wasPublished ? null : 'discarded')
        expect(actions(from.document)[0]).toMatchObject({ label: wasPublished ? 'Ship' : 'Publish' })

        if (wasPublished) return
        await saver.reopen()
        await pass()
        // All the person saw is kept, and where the newer draft says otherwise that is told.
        expect(from.document).toMatchObject({ title: 'Draft', actions: [{ label: 'Ship' }, {}] })
        expect(saver.state.conflicts).toMatchObject([{ name: 'title', other: { value: 'Another' } }])
    })

    it('does not take a value that cannot be written, and says why', async () => {
        const { from, saver } = await saved()
        const item = action(saver, 'ota')

        expect(saver.edit(['limit'], Number.NaN)).toMatch(/cannot be saved/)
        expect(saver.edit(['actions', item], { id: 'ota', most: [Number.POSITIVE_INFINITY] })).toBeTruthy()
        expect(saver.edit(['title'], 'Fine', 'choice')).toBeUndefined()
        await expect(saver.flush()).resolves.toBe(true)
        expect(from.document).toEqual({ ...published, title: 'Fine' })
    })

    it.each(['drop', 'reopen'] as const)('does not keep the back-off of what %s settled', async (how) => {
        const { from, saver } = await saved()
        from.offline = true
        saver.edit(label(saver), 'Ship', 'choice')
        await pass(7000)
        from.offline = false
        await saver[how]()
        saver.edit(label(saver), 'Ship it', 'choice')
        await pass()

        expect(actions(from.document)[0]).toMatchObject({ label: 'Ship it' })
    })

    it('goes on waiting as long as the server asked, and says why', async () => {
        const { from, saver } = await saved()
        from.refuse = refusal(429, 'rate_limited', 60)
        saver.edit(label(saver), 'Ship', 'choice')
        await pass()
        await saver.drop()
        expect(saver.state).toMatchObject({ status: 'saved', error: null, retrying: false })

        saver.edit(label(saver), 'Ship it', 'choice')
        await pass()
        expect(saver.state).toMatchObject({ status: 'failed', retrying: true })
        expect(saver.state.error).toMatchObject({ code: 'rate_limited' })
        await pass(60_000)
        expect(saver.state.status).toBe('saved')
    })

    it('gives no reason once nothing is left that it keeps from being saved', async () => {
        const { from, saver } = await saved()
        from.refuse = refusal(429, 'rate_limited', 60)
        saver.edit(label(saver), 'Ship', 'choice')
        await pass()
        saver.edit(label(saver), 'Publish', 'choice')

        expect(saver.state).toMatchObject({ status: 'saved', error: null, retrying: false })
    })

    it('does not keep a back-off for a value that was typed back', async () => {
        const { from, saver } = await saved()
        from.refuse = refusal(408, 'request.timeout')
        saver.edit(label(saver), 'Ship', 'choice')
        await pass()
        saver.edit(label(saver), 'Publish', 'choice')
        saver.edit(label(saver), 'Ship it', 'choice')
        await pass()

        expect(actions(from.document)[0]).toMatchObject({ label: 'Ship it' })
    })

    it('is saved, with no reason left, once a read shows that a lost save landed', async () => {
        const { from, saver } = await saved()
        from.lose = true
        saver.edit(label(saver), 'Ship', 'choice')
        await pass()
        from.clock = 5000
        saver.adopt(from.draft as Stored)
        await pass()

        expect(saver.state).toMatchObject({ status: 'saved', error: null, retrying: false, savedAt: 5000 })
        saver.edit(label(saver), 'Ship it', 'choice')
        await pass()
        expect(actions(from.document)[0]).toMatchObject({ label: 'Ship it' })
    })

    it('says by flush whether all is saved, what was typed during it too', async () => {
        const { from, saver } = await saved()
        const { held, release } = gate()
        from.hold = held
        saver.edit(label(saver), 'Ship')
        const flushed = saver.flush()
        await pass()
        saver.edit(label(saver), 'Ship it')
        release()

        await expect(flushed).resolves.toBe(false)
        await expect(saver.flush()).resolves.toBe(true)
    })
})

describe('an offer of theirs that they have since moved on from', () => {
    const theirs = (from: ReturnType<typeof server>, patch: object) =>
        from.write({
            ...from.document,
            actions: from.document.actions.map((each) => (each.id === 'ota' ? { ...each, ...patch } : each))
        })
    const read = async (saver: DraftSaver, from: ReturnType<typeof server>) => {
        saver.adopt(from.draft as Stored)
        await pass()
    }
    const names = (saver: DraftSaver) => saver.state.conflicts.map((each) => each.name)

    it.each([
        ['writes it again', (from: ReturnType<typeof server>) => void theirs(from, { label: 'Again' })],
        [
            'removes the item',
            (from: ReturnType<typeof server>) =>
                void from.write({ ...from.document, actions: from.document.actions.slice(1) })
        ]
    ])('is gone when the other side %s', async (_, move) => {
        const { from, saver } = await saved()
        theirs(from, { label: 'Theirs' })
        saver.edit(label(saver), 'Ship', 'choice')
        await pass()
        // Our save wrote over theirs: the offer is the way back, and stays while they leave the place alone.
        from.write({ ...from.document, title: 'Elsewhere' })
        await read(saver, from)
        expect(names(saver)).toEqual(['actions[ota].label'])

        move(from)
        await read(saver, from)
        expect(names(saver)).toEqual([])
    })

    it('stays when the save of ours that wrote over theirs landed without an answer', async () => {
        const { from, saver } = await saved()
        theirs(from, { label: 'Theirs' })
        from.lose = true
        saver.edit(label(saver), 'Ship', 'choice')
        await pass(2000)

        expect(saver.state.status).toBe('saved')
        expect(names(saver)).toEqual(['actions[ota].label'])
    })

    it('is gone when they order the list anew, and stays while only its items change', async () => {
        const list = ['a', 'b', 'c'].map((id) => ({ id, label: id }))
        const [a, b, c] = list as [object, object, object]
        const from = server()
        from.write({ title: 'T', actions: list })
        const { saver } = start(from)
        from.write({ title: 'T', actions: [b, c, a] })
        const [x, y, z] = (saver.state.document as Doc).actions
        saver.edit(['actions'], [z, x, y], 'choice')
        await pass()
        expect(names(saver)).toEqual(['actions'])

        from.write({ ...from.document, actions: [...from.document.actions, { id: 'd' }] })
        await read(saver, from)
        expect(names(saver)).toEqual(['actions'])

        from.write({ ...from.document, actions: [...from.document.actions].reverse() })
        await read(saver, from)
        expect(names(saver)).toEqual([])
    })
})

describe('reads that come late, and a saver that is done with', () => {
    it('is not taken back by a read that started before what it saved', async () => {
        const from = server()
        const before = from.write(published)
        const { saver } = start(from)
        const { held, release } = gate()
        from.holdRead = held
        saver.adopt({ draft: null, document: published, revisionId: 'r-0' })
        await pass()
        saver.edit(label(saver), 'Ship', 'choice')
        await pass()

        release()
        saver.adopt(before)
        await pass()

        expect(actions(saver.state.document)[0]?.label).toBe('Ship')
        expect(saver.state.stored.draft?.draftVersion).toBe(2)
    })

    it('is not emptied by a read from before its draft was opened', async () => {
        const { from, saver } = start()
        const { held, release } = gate()
        from.holdRead = held
        saver.adopt({ draft: null, document: published, revisionId: 'r-1' })
        await pass()
        saver.edit(label(saver), 'Ship', 'choice')
        await pass()

        release()
        await pass()

        expect(actions(saver.state.document)[0]?.label).toBe('Ship')
        expect(saver.state.stored.draft?.draftVersion).toBe(1)
    })

    it('takes no offer for a list that is gone, or while it drops', async () => {
        const { from, saver } = start()
        const offer: Conflict = { kind: 'order', path: ['nothing'], name: 'nothing', other: { order: [] } }
        saver.take(offer)

        const { held, release } = gate()
        from.holdRead = held
        const dropped = saver.drop()
        await pass()
        const kept: Conflict = { kind: 'changed', path: ['title'], name: 'title', other: { value: 'Theirs' } }
        from.write({ ...published, title: 'Draft' })
        saver.take(kept)
        release()
        await dropped

        expect(from.puts).toEqual([])
        expect(valueAt(saver.state.document, ['nothing'])).toBeUndefined()
    })

    it('reads nothing for what it already holds', () => {
        const { from, saver } = start()
        saver.adopt({ draft: null, document: published, revisionId: 'r-0' })

        expect(from.reads).toBe(0)
    })

    it('writes, retries and tells nothing once disposed', async () => {
        const { from, saver } = start()
        const told = vi.fn()
        const { held, release } = gate()
        from.hold = held
        from.refuse = refusal(408, 'request.timeout')
        saver.edit(label(saver), 'Ship', 'choice')
        await pass()
        saver.subscribe(told)

        saver.dispose()
        release()
        saver.edit(['title'], 'Later', 'choice')
        await saver.flush()
        await saver.retry()
        await pass(120_000)

        expect(from.puts).toHaveLength(1)
        expect(told).not.toHaveBeenCalled()
    })
})

describe('what is offered back, and where a draft was published meanwhile', () => {
    it('keeps one conflict for one place, the later one', async () => {
        const { from, saver } = await saved()
        for (const theirs of ['First', 'Second']) {
            from.write({ ...from.document, title: theirs })
            saver.edit(['title'], `over ${theirs}`, 'choice')
            await pass()
        }

        expect(saver.state.conflicts).toMatchObject([{ name: 'title', other: { value: 'Second' } }])
    })

    it('tells of an edit to an item someone else removed, and can put it back', async () => {
        const { from, saver } = await saved()
        const gone = label(saver)
        saver.adopt(from.write({ ...from.document, actions: [from.document.actions[1]] }))
        await pass()
        saver.edit(gone, 'Ship', 'choice')
        await pass()
        expect(saver.state).toMatchObject({ status: 'saved', unsaved: false })
        expect(saver.state.conflicts).toMatchObject([{ kind: 'gone', name: 'actions[ota]' }])

        saver.take(saver.state.conflicts[0] as never)
        await pass()
        expect(actions(from.document).map((each) => each.label)).toEqual(['Ship', 'Build'])
    })

    it('puts the other side’s order back when asked', async () => {
        const from = server()
        from.write({ actions: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] })
        const { saver } = start(from)
        const [a, b, c] = valueAt(saver.state.document, ['actions']) as Doc['actions']
        from.write({ actions: [{ id: 'b' }, { id: 'a' }, { id: 'c' }] })

        saver.edit(['actions'], [c, a, b], 'choice')
        await pass()
        expect(actions(from.document).map((each) => each.id)).toEqual(['c', 'a', 'b'])
        expect(saver.state.conflicts).toMatchObject([{ kind: 'order', name: 'actions' }])

        saver.take(saver.state.conflicts[0] as never)
        await pass()
        expect(actions(from.document).map((each) => each.id)).toEqual(['b', 'a', 'c'])
    })

    it('starts a draft on what was published when ours was published meanwhile', async () => {
        const { from, saver } = await saved()
        from.close(true)

        saver.edit(label(saver), 'Ship', 'choice')
        await pass()

        expect(from.puts.at(-1)?.from).toEqual({ baseRevisionId: 'r-9' })
        expect(from.document).toMatchObject({ title: 'Draft' })
        expect(saver.state).toMatchObject({ status: 'saved', conflicts: [] })
    })
})

// Whatever the answer to a save and whoever else wrote, an edit is on the server, or shown and still to be
// saved, or told.
describe('every edit, through every answer', () => {
    const answers = {
        ok: () => {},
        'a stale version': (from: ReturnType<typeof server>) => {
            from.refuse = refusal(412, 'config.draft_conflict')
        },
        'waiting for approval': (from: ReturnType<typeof server>) => {
            from.refuse = refusal(409, 'config.pending_approval')
            from.write(from.document, 'pending_approval')
        },
        'refused as invalid': (from: ReturnType<typeof server>) => {
            from.refuse = refusal(422, 'validation.failed')
        },
        'asked to wait': (from: ReturnType<typeof server>) => {
            from.refuse = refusal(429, 'rate_limited', 5)
        },
        'a server failure': (from: ReturnType<typeof server>) => {
            from.refuse = refusal(503, 'unavailable')
        },
        'an answer lost after it landed': (from: ReturnType<typeof server>) => {
            from.lose = true
        },
        'an answer lost before it landed': (from: ReturnType<typeof server>) => {
            from.refuse = offline
        }
    }
    const others = { nobody: null, elsewhere: 'theirs', 'in the same place': 'title' } as const
    const table = Object.keys(answers).flatMap((answer) =>
        Object.keys(others).flatMap((other) =>
            // Typed during the save: another field, or the same one again.
            ['style', 'title'].flatMap((during) =>
                ['nothing', 'a note'].map((after) => [answer, other, during, after] as const)
            )
        )
    )

    it.each(table)('%s, %s writing, %s typed during it, %s after', async (answer, other, during, after) => {
        const { from, saver } = await saved()
        const typed: Record<string, string> = {}
        const type = (name: string, value: string) => {
            typed[name] = value
            saver.edit([name], value, 'choice')
        }
        const theirs = others[other as keyof typeof others]
        if (theirs) from.write({ ...from.document, [theirs]: 'Theirs' })
        const { held, release } = gate()
        from.hold = held
        answers[answer as keyof typeof answers](from)

        type('title', 'Before')
        await pass()
        type(during, 'During')
        release()
        await pass()
        if (after === 'a note') type('note', 'After')
        await pass(120_000)

        const server = from.document as Record<string, unknown>
        const shown = plain(saver.state.document) as Record<string, unknown>
        const told = saver.state.conflicts.map((conflict) => conflict.name)

        for (const [name, value] of Object.entries(typed)) {
            const kept = server[name] === value || (shown[name] === value && saver.state.unsaved)
            expect(kept || told.includes(name), `${name}: ${JSON.stringify({ server, shown, told })}`).toBe(
                true
            )
        }
        if (theirs) {
            const value = server[theirs] ?? shown[theirs]
            expect(value === 'Theirs' || told.includes(theirs), `theirs lost: ${value}`).toBe(true)
        }
        // Nothing but a wait for approval keeps it from being saved in the end.
        expect(saver.state.status).toBe(saver.state.held === 'pending_approval' ? 'held' : 'saved')
        expect(saver.state.stored.draft === null).toBe(false)
        expect(keyOf((saver.state.document as Doc).actions[0])).toBeDefined()
    })
})
