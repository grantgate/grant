// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from './api.ts'
import { action, actions, gate, pass, plain, published, server, start } from './draft-saver.fixtures.ts'
import type { DraftSaver } from './draft-saver.ts'

beforeEach(() => {
    vi.useFakeTimers()
})
afterEach(() => {
    vi.useRealTimers()
})

const label = (saver: DraftSaver, id = 'ota') => ['actions', action(saver, id), 'label'] as const
const refusal = (status: number, code: string, retryAfter?: number) => {
    const error = new ApiError(status, code, `Refused (${code}).`)
    error.retryAfter = retryAfter
    return error
}
/** A saver over a draft already saved once. */
async function saved() {
    const at = start()
    at.saver.edit(['title'], 'Draft', 'choice')
    await pass()
    return at
}

describe('saving the draft by itself', () => {
    it('waits for typing to stop, and opens the draft on what is published', async () => {
        const { from, saver } = start()
        saver.edit(label(saver), 'S')
        await pass(500)
        saver.edit(label(saver), 'Ship')
        await pass(799)
        expect(from.puts).toEqual([])
        expect(saver.state).toMatchObject({ status: 'waiting', unsaved: true })

        from.clock = 123
        await pass(1)
        expect(from.puts).toEqual([
            { document: plain(saver.state.document), from: { baseRevisionId: 'r-0' } }
        ])
        expect(saver.state).toMatchObject({ status: 'saved', unsaved: false, savedAt: 123 })
        expect(from.holds).toHaveLength(1)
    })

    it('saves a choice at once, one save at a time, and keeps what is typed meanwhile', async () => {
        const { from, saver } = start()
        const { held, release } = gate()
        from.hold = held
        saver.edit(['title'], 'One', 'choice')
        await pass()
        saver.edit(label(saver), 'Ship', 'choice')
        await pass()
        expect(from.puts).toHaveLength(1)
        expect(saver.state).toMatchObject({ status: 'saving', unsaved: true })

        release()
        await pass()
        expect(from.puts).toHaveLength(2)
        expect(from.document).toEqual(plain(saver.state.document))
        expect(saver.state.status).toBe('saved')
    })

    it('resolves a flush only once what it was asked to save is saved', async () => {
        const { from, saver } = start()
        const { held, release } = gate()
        from.hold = held
        saver.edit(['title'], 'One', 'choice')
        await pass()
        saver.edit(label(saver), 'Ship')
        const flushed = vi.fn()
        void saver.flush().then(flushed)
        await pass()
        expect(flushed).not.toHaveBeenCalled()

        release()
        await pass()
        expect(flushed).toHaveBeenCalled()
        expect(actions(from.document)[0]?.label).toBe('Ship')
    })

    it('does not send again what the server cannot take, until it is changed', async () => {
        const { from, saver } = start()
        from.refuse = refusal(422, 'validation.failed')
        saver.edit(label(saver), 'Ship', 'choice')
        await pass(120_000)
        expect(from.puts).toHaveLength(1)
        expect(saver.state).toMatchObject({ status: 'failed', retrying: false, unsaved: true })

        saver.edit(label(saver), 'Ship it', 'choice')
        await pass()
        expect(saver.state.status).toBe('saved')
    })

    it('tries again later each time, and at once when asked', async () => {
        const { from, saver } = start()
        from.offline = true
        saver.edit(label(saver), 'Ship', 'choice')
        await pass()
        await pass(1999)
        expect(from.puts).toHaveLength(1)
        expect(saver.state).toMatchObject({ status: 'failed', retrying: true })

        from.offline = false
        await saver.retry()
        expect(saver.state.status).toBe('saved')
    })

    it('tries again when asked after a refusal of the role', async () => {
        const { from, saver } = start()
        from.refuse = refusal(403, 'auth.forbidden')
        saver.edit(label(saver), 'Ship', 'choice')
        await pass(60_000)
        expect(saver.state).toMatchObject({ status: 'held', held: 'forbidden', unsaved: true })

        await saver.retry()
        expect(saver.state).toMatchObject({ status: 'saved', held: null })
    })

    it('holds on a draft that waits for approval, and goes on once it is a draft again', async () => {
        const from = server()
        from.write(published, 'pending_approval')
        const { saver } = start(from)
        expect(saver.state).toMatchObject({ status: 'held', held: 'pending_approval' })
        saver.edit(label(saver), 'Ship', 'choice')
        await pass(5000)
        expect(from.puts).toEqual([])

        saver.adopt(from.write(published))
        await pass()
        expect(actions(from.document)[0]?.label).toBe('Ship')
        expect(saver.state).toMatchObject({ status: 'saved', held: null })
    })

    it('puts ours on a newer draft, tells what both changed, and takes theirs when asked', async () => {
        const { from, saver } = await saved()
        from.write({ ...from.document, title: 'Theirs', extra: 1 })

        saver.edit(['title'], 'Ours', 'choice')
        await pass()
        expect(from.document).toMatchObject({ title: 'Ours', extra: 1 })
        expect(saver.state.conflicts).toMatchObject([{ kind: 'changed', name: 'title' }])

        saver.take(saver.state.conflicts[0] as never)
        await pass()
        expect(from.document.title).toBe('Theirs')
        expect(saver.state.conflicts).toEqual([])
    })

    it.each([
        ['typing into it', false],
        ['waiting for approval', true]
    ])('asks before it opens a new draft for a discarded one, %s', async (_, pending) => {
        const { from, saver } = await saved()
        if (pending) saver.adopt(from.write(from.document, 'pending_approval'))
        await pass()
        saver.edit(label(saver), 'Ship', 'choice')
        if (pending) saver.adopt(from.write(from.document, 'draft'))
        from.close(false)
        if (pending) saver.adopt({ draft: null, document: published, revisionId: 'r-0' })
        await pass(60_000)

        expect(saver.state).toMatchObject({ status: 'held', held: 'discarded', unsaved: true })
        expect(from.draft).toBeNull()

        await saver.reopen()
        await pass()
        expect(actions(from.document)[0]?.label).toBe('Ship')
        expect(saver.state).toMatchObject({ status: 'saved', held: null })
    })
})

describe('a save on its way while the person types back', () => {
    it('counts what is shown as unsaved until what was sent is it, or has been written over', async () => {
        const { from, saver } = await saved()
        const { held, release } = gate()
        from.hold = held
        saver.edit(['title'], 'New', 'choice')
        await pass()
        saver.edit(['title'], 'Draft')

        expect(saver.state.unsaved).toBe(true)
        release()
        await pass(800)
        expect(from.document).toMatchObject({ title: 'Draft' })
        expect(saver.state).toMatchObject({ status: 'saved', unsaved: false })
    })

    it('reads the newer draft after a refused save of what was typed back meanwhile', async () => {
        const { from, saver } = await saved()
        const { held, release } = gate()
        from.hold = held
        saver.edit(['title'], 'New', 'choice')
        await pass()
        saver.edit(['title'], 'Draft', 'choice')
        from.write({ ...from.document, note: 'Theirs' })
        release()
        await pass(1000)

        expect(plain(saver.state.document)).toMatchObject({ title: 'Draft', note: 'Theirs' })
        expect(saver.state).toMatchObject({ status: 'saved', conflicts: [] })
        expect(from.puts).toHaveLength(2)
    })

    it('reads once, not over and over, where that read is of an older version', async () => {
        const { from, saver } = await saved()
        const older = from.draft
        saver.edit(['title'], 'Again', 'choice')
        await pass()
        const open = from.ports.open
        let reads = 0
        // Behind for a few answers, as a copy of the database can be.
        from.ports.open = async () => (++reads < 4 ? older : await open())
        const { held, release } = gate()
        from.hold = held
        saver.edit(['title'], 'New', 'choice')
        await pass()
        saver.edit(['title'], 'Again', 'choice')
        from.write({ ...from.document, note: 'Theirs' })
        release()
        await pass(1000)

        expect(reads).toBe(1)
        expect(saver.state.status).toBe('saved')
    })
})
