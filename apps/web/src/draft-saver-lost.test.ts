// SPDX-License-Identifier: Apache-2.0
// A save whose answer never came, and what else is read, dropped or typed while the draft moves on.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    action,
    actions,
    type Doc,
    gate,
    ids,
    list,
    names,
    pass,
    plain,
    published,
    refusal,
    saved,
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

const label = (saver: DraftSaver, id = 'ota') => ['actions', action(saver, id), 'label'] as const
const rename = (saver: DraftSaver, id: string, to: string) =>
    saver.edit(['actions', action(saver, id), 'id'], to, 'choice')

describe('a save whose answer never came', () => {
    it('is sent again as it was until the version moves, so that arriving late it is known for ours', async () => {
        const { from, saver } = await saved()
        from.late = true
        rename(saver, 'ota', 'ship')
        await pass()
        rename(saver, 'ship', 'ship2')
        const { held, release } = gate()
        from.hold = held
        await pass(2000)
        // The first one arrives before the retry does.
        from.land()
        release()
        await pass()

        expect(ids(from.document)).toEqual(['ship2', 'native'])
        expect(names(saver)).toEqual([])
        expect(saver.state.status).toBe('saved')
    })

    it('sends the same again, so that a retry that arrives undoes nothing typed back after it', async () => {
        const { from, saver } = await saved()
        from.refuse = new TypeError('Failed to fetch')
        saver.edit(label(saver), 'Ship', 'choice')
        await pass()
        saver.edit(label(saver), 'Ship it', 'choice')
        // The retry is made, and its answer is lost too.
        from.lose = true
        await pass(2000)
        saver.edit(label(saver), 'Ship', 'choice')
        await pass(5000)

        expect(actions(from.document)[0]).toMatchObject({ label: 'Ship' })
    })

    it('tells, rather than undoes, that what it added was removed some versions on', async () => {
        const { from, saver } = await saved()
        from.lose = true
        saver.edit(['actions'], [...list(saver), { id: 'qa', label: 'QA' }], 'choice')
        await pass()
        theirs(from, (now) => ({ actions: now.actions.filter((each) => each.id !== 'qa') }))
        await pass(2000)

        expect(names(saver)).toEqual(['they-removed actions[qa]'])
        saver.take(saver.state.conflicts[0] as never)
        await pass()
        expect(ids(from.document)).toEqual(['ota', 'native'])
    })

    it('tells that what it changed holds the old value again some versions on', async () => {
        const { from, saver } = await saved()
        from.lose = true
        saver.edit(label(saver), 'Ship', 'choice')
        await pass()
        theirs(from, (now) => ({
            actions: now.actions.map((each) => ({
                ...each,
                label: each.id === 'ota' ? 'Publish' : each.label
            }))
        }))
        await pass(2000)

        expect(names(saver)).toEqual(['changed actions[ota].label'])
        expect(saver.state.conflicts[0]?.other).toMatchObject({ value: 'Publish' })
        expect(actions(from.document)[0]).toMatchObject({ label: 'Ship' })
    })

    it('tells that what it removed is there again some versions on, and leaves it out', async () => {
        const { from, saver } = await saved()
        from.lose = true
        saver.edit(['actions', action(saver, 'native')], undefined, 'choice')
        await pass()
        theirs(from, (now) => ({ actions: [...now.actions, published.actions[1]] }))
        await pass(2000)

        expect(names(saver)).toEqual(['we-removed actions[native]'])
        expect(ids(from.document)).toEqual(['ota'])
    })

    it('takes what they removed after it, where what it holds shows that it had arrived', async () => {
        const { from, saver } = await saved()
        from.lose = true
        saver.edit(['title'], 'Shipping')
        saver.edit(label(saver), 'Ship')
        await pass(800)
        theirs(from, (now) => ({ actions: now.actions.slice(1) }))
        await pass(2000)

        expect(ids(from.document)).toEqual(['native'])
        expect(names(saver)).toEqual([])
    })

    it('does not double an added item with no name that they have changed since', async () => {
        const { from, saver } = await saved()
        from.lose = true
        const added = { type: 'text', text: 'hello' }
        saver.edit(
            [],
            { ...(saver.state.document as object), title: 'With blocks', blocks: [added] },
            'choice'
        )
        await pass()
        theirs(from, () => ({ blocks: [{ type: 'text', text: 'hello there' }] }))
        await pass(2000)

        expect(plain(from.document as Record<string, unknown>).blocks).toEqual([
            { type: 'text', text: 'hello there' }
        ])
    })

    it('is not taken to have arrived because the same person saved something else next', async () => {
        const { from, saver } = await saved()
        from.refuse = new TypeError('Failed to fetch')
        saver.edit(label(saver), 'Ship', 'choice')
        await pass()
        // Another tab of theirs: the server keeps what it was sent, so ours would read as we sent it.
        from.write({ ...from.document, title: 'From another tab' })
        await pass(2000)

        expect(from.document).toMatchObject({ title: 'From another tab', actions: [{ label: 'Ship' }, {}] })
    })

    it('takes nothing that is only gone for a sign that it had arrived', async () => {
        const { from, saver } = await saved()
        from.refuse = new TypeError('Failed to fetch')
        saver.edit(['title'], 'Mine')
        saver.edit(['actions', action(saver, 'native')], undefined)
        await pass(800)
        theirs(from, (now) => ({ actions: now.actions.slice(0, 1) }))
        theirs(from, () => ({ title: 'Theirs' }))
        await pass(2000)

        expect(from.document).toMatchObject({ title: 'Mine' })
        expect(names(saver)).toEqual(['changed title'])
    })

    it('opens no second draft, and loses nothing, where the first save of all arrives late', async () => {
        const { from, saver } = start()
        from.late = true
        saver.edit(label(saver), 'Ship', 'choice')
        await pass()
        saver.edit(label(saver), 'Publish', 'choice')
        const { held, release } = gate()
        from.hold = held
        await pass(2000)
        from.land()
        release()
        await pass()

        expect(actions(from.document)[0]).toMatchObject({ label: 'Publish' })
        expect(names(saver)).toEqual([])
        expect(saver.state.status).toBe('saved')
    })
})

describe('what is thrown away, kept or put back', () => {
    it('drops what was thrown away although a reopen was still reading', async () => {
        const { from, saver } = await saved()
        saver.edit(label(saver), 'Ship')
        from.close(false)
        await pass(800)
        const { held, release } = gate()
        from.holdPublished = held
        const both = Promise.all([saver.reopen(), saver.drop()])
        release()
        await both
        await pass(1000)

        expect(saver.state).toMatchObject({ status: 'saved', held: null })
        expect(actions(saver.state.document)[0]).toMatchObject({ label: 'Publish' })
        expect(from.draft).toBeNull()
    })

    it('reopens with everything the person sees, what was saved before the discard too', async () => {
        const { from, saver } = await saved()
        saver.edit(label(saver), 'Ship')
        from.close(false)
        await pass(800)
        expect(saver.state.held).toBe('discarded')
        await saver.reopen()
        await pass()

        expect(from.document).toMatchObject({ title: 'Draft', actions: [{ label: 'Ship' }, {}] })
        expect(names(saver)).toEqual([])
    })
})

describe('a reopen over what was published since the draft was made', () => {
    /** Our draft is discarded with a change not saved, and someone else publishes. */
    async function overtaken(change: (actions: Doc['actions']) => Doc['actions']) {
        const { from, saver } = await saved()
        saver.edit(label(saver), 'Ship')
        from.close(false)
        from.publish({ ...published, actions: change(published.actions) })
        await pass(800)
        await saver.reopen()
        await pass()
        return { from, saver }
    }

    it('keeps what they published, and puts ours on it', async () => {
        const { from, saver } = await overtaken(
            ([ota, native]) =>
                [ota as Doc, { ...native, label: 'Compile' }, { id: 'qa', label: 'QA' }] as Doc['actions']
        )

        expect(from.document).toMatchObject({
            title: 'Draft',
            actions: [{ label: 'Ship' }, { label: 'Compile' }, { id: 'qa' }]
        })
        expect(names(saver)).toEqual([])
    })

    it('tells where they published a change at the place ours changed', async () => {
        const { from, saver } = await overtaken(
            ([ota, native]) => [{ ...ota, label: 'Release it' }, native as Doc] as Doc['actions']
        )

        expect(actions(from.document)[0]).toMatchObject({ label: 'Ship' })
        expect(names(saver)).toEqual(['changed actions[ota].label'])
        expect(saver.state.conflicts[0]?.other).toMatchObject({ value: 'Release it' })
    })

    it('changes nothing where what the draft was made on cannot be read', async () => {
        const { from, saver } = await saved()
        saver.edit(label(saver), 'Ship')
        from.close(false)
        await pass(800)
        from.offline = true

        await expect(saver.reopen()).rejects.toThrow('Failed to fetch')
        expect(saver.state).toMatchObject({ held: 'discarded', unsaved: true })
    })
})

describe('what is said while something stands in the way', () => {
    it('keeps the reason a refusal of the role gave, through what is typed next', async () => {
        const { from, saver } = await saved()
        from.refuse = refusal(403, 'auth.forbidden')
        saver.edit(['title'], 'Mine', 'choice')
        await pass()
        saver.edit(['title'], 'Mine too')

        expect(saver.state).toMatchObject({ held: 'forbidden', error: { code: 'auth.forbidden' } })
    })

    it.each(['pending_approval', 'discarded'] as const)(
        'gives no earlier reason once held: %s',
        async (held) => {
            const { from, saver } = await saved()
            from.refuse = refusal(429, 'rate_limited', 60)
            saver.edit(['title'], 'Mine', 'choice')
            await pass()
            if (held === 'discarded') from.close(false)
            else from.write(from.document, 'pending_approval')
            saver.adopt(from.draft ?? { draft: null, document: published, revisionId: 'r-0' })
            await pass()

            expect(saver.state).toMatchObject({ status: 'held', held, error: null })
        }
    )

    it('says that a value typed while it reads the draft again is not taken', async () => {
        const { from, saver } = await saved()
        const { held, release } = gate()
        from.holdRead = held
        const dropped = saver.drop()
        await pass()

        expect(saver.edit(['title'], 'Meanwhile')).toBe('draft.readingAgain')
        release()
        await dropped
    })

    it('does not take a list with a hole in it', async () => {
        const { saver } = await saved()
        const holes = ['a']
        holes[2] = 'c'

        expect(saver.edit(['list'], holes)).toBe('draft.cannotSave')
        expect(saver.edit(['list'], { inner: holes })).toBe('draft.cannotSave')
    })
})
