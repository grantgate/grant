// SPDX-License-Identifier: Apache-2.0
// The saver by property: our saves lost, or arriving late, before, between and after reads, with others writing
// in between. Seeded, so that a failure can be run again.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { keyOf } from './draft-document.ts'
import { pass, plain, server, start } from './draft-saver.fixtures.ts'

beforeEach(() => {
    vi.useFakeTimers()
})
afterEach(() => {
    vi.useRealTimers()
})

/** `uid` is the test's own name for an action: the saver reads nothing into it. */
type Action = { uid: string; id: string; label: string; style: string }
type Doc = { title: string; note: string; actions: Action[]; blocks: { type: string; text: string }[] }

const action = (uid: string): Action => ({ uid, id: uid, label: uid, style: 's' })
const first: Doc = { title: 'T', note: 'N', actions: [action('a'), action('b')], blocks: [] }

/** A small seeded generator (mulberry32). */
function random(seed: number) {
    let state = seed
    const next = () => {
        state = (state + 0x6d2b79f5) | 0
        let t = Math.imul(state ^ (state >>> 15), 1 | state)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    return {
        below: (n: number) => Math.floor(next() * n),
        chance: (p: number) => next() < p,
        next
    }
}

/**
 * One run. Where `contested`, the others also write over what we write, put it back and remove it: then ours may
 * go, but never without their having seen it, or a word.
 */
async function run(seed: number, contested: boolean) {
    const roll = random(seed)
    const why = `seed ${seed}`
    const from = server(first)
    if (roll.chance(0.7)) from.write(first)
    const { saver } = start(from)

    const told = new Set<string>()
    /** Which action was ever called what. */
    const called = new Map<string, string>()
    const shown = () => saver.state.document as Doc
    const stored = () => from.document as unknown as Doc
    saver.subscribe(() => {
        for (const { name } of saver.state.conflicts) told.add(name)
    })

    /** What each side last wrote at each place, and the places of ours that they wrote over having seen. */
    const ours = new Map<string, string>()
    const theirs = new Map<string, string>()
    const overridden = new Set<string>()
    const removed = new Set<string>()
    /** Removed by them at all: what they had written on it went with their removal. */
    const dropped = new Set<string>()
    const added = { ours: new Set<string>(), theirs: new Set<string>() }
    const blocks = new Set<string>()
    const titles = ['T']
    /** Those we removed and have not put back. */
    const taken = new Map<string, Action>()
    const everTaken = new Set<string>()
    let order: string[] | undefined
    let count = 0

    const mine = (place: string, value: string) => {
        ours.set(place, value)
        overridden.delete(place)
    }
    const type = () => (roll.chance(0.5) ? 'typing' : 'choice')

    const edit = () => {
        const list = shown().actions
        const target = list[roll.below(list.length)]
        const value = `o${++count}`
        const what = roll.below(9)
        const at = target && (['actions', { key: keyOf(target) as string }] as const)

        if (what === 0 && at) {
            mine(`${target.uid}.label`, value)
            saver.edit([...at, 'label'], value, type())
        } else if (what === 1) {
            titles.push(value)
            mine('title', value)
            saver.edit(['title'], value, type())
        } else if (what === 6) {
            // Back to one it had before.
            const earlier = titles[roll.below(titles.length)] as string
            if (earlier === shown().title) return
            // Where others write it too, back to how it was is no change of ours, and theirs may stand.
            if (contested) ours.delete('title')
            else mine('title', earlier)
            saver.edit(['title'], earlier, type())
        } else if (what === 7 && at) {
            taken.set(target.uid, target)
            everTaken.add(target.uid)
            order = undefined
            ours.delete(`${target.uid}.label`)
            ours.delete(`${target.uid}.id`)
            saver.edit(at, undefined, 'choice')
        } else if (what === 8) {
            const back = [...taken.values()].at(-1)
            if (!back) return
            taken.delete(back.uid)
            order = undefined
            saver.edit(['actions'], [...list, back], 'choice')
        } else if (what === 2 && at) {
            mine(`${target.uid}.id`, value)
            called.set(value, target.uid)
            saver.edit([...at, 'id'], value, type())
        } else if (what === 3) {
            added.ours.add(value)
            called.set(value, value)
            mine(`${value}.label`, value)
            saver.edit(['actions'], [...list, action(value)], 'choice')
        } else if (what === 4) {
            blocks.add(value)
            saver.edit(['blocks'], [...shown().blocks, { type: 'text', text: value }], 'choice')
        } else if (what === 5 && list.length > 1) {
            const swapped = [...list].reverse()
            order = swapped.map((each) => each.uid)
            saver.edit(['actions'], swapped, 'choice')
        }
    }

    const write = () => {
        const now = plain(stored())
        const target = now.actions[roll.below(now.actions.length)]
        const value = `t${++count}`
        const what = roll.below(contested ? 7 : 3)
        /** Writing over what of ours the server holds is done having seen it. */
        const over = (place: string, held: string) => {
            if (ours.get(place) === held) overridden.add(place)
        }

        if (what === 0) {
            theirs.set('note', value)
            now.note = value
        } else if (what === 1 && target) {
            theirs.set(`${target.uid}.style`, value)
            target.style = value
        } else if (what === 2) {
            added.theirs.add(value)
            called.set(value, value)
            now.actions.push(action(value))
        } else if ((what === 3 || what === 4) && target) {
            over(`${target.uid}.label`, target.label)
            target.label = what === 3 ? value : target.uid
        } else if (what === 5) {
            over('title', now.title)
            now.title = value
        } else if (target) {
            // Removed having seen all of ours on it.
            const seen = ['label', 'id'].every((field) => {
                const place = `${target.uid}.${field}`
                const last = ours.get(place)
                return last === undefined || overridden.has(place) || last === target[field as 'label' | 'id']
            })
            if (seen) removed.add(target.uid)
            dropped.add(target.uid)
            now.actions = now.actions.filter((each) => each !== target)
        }
        from.write(now)
    }

    for (let step = 8 + roll.below(16); step > 0; step -= 1) {
        const fate = roll.next()
        from.late = fate < 0.2
        from.lose = fate >= 0.2 && fate < 0.4
        from.refuse = fate >= 0.4 && fate < 0.45 ? new TypeError('Failed to fetch') : null

        const what = roll.next()
        if (what < 0.35) edit()
        else if (what < 0.55) write()
        else if (what < 0.7 && from.draft) saver.adopt(from.draft)
        else if (what < 0.8) from.land()
        else await pass([0, 800, 2000, 5000, 30_000][roll.below(5)])
        await pass()
    }
    from.late = from.lose = false
    from.refuse = null
    for (let n = 0; n < 6; n += 1) {
        while (from.pending.length) from.land()
        if (from.draft) saver.adopt(from.draft)
        await pass(60_000)
    }

    const end = stored()
    const names = [...told].join()
    expect(saver.state.status, `${why}: status`).toBe('saved')
    expect(plain(shown()), `${why}: shown and stored`).toEqual(end)
    for (const list of [
        end.actions.map((each) => each.uid),
        end.actions.map((each) => each.id),
        end.blocks.map((each) => each.text)
    ]) {
        expect(new Set(list).size, `${why}: twice in ${list.join()}`).toBe(list.length)
    }

    const found = new Map(end.actions.map((each) => [each.uid, each]))
    /** Whether a word was said of this field of the action, or of the whole of it. */
    const said = (uid: string, field?: string) =>
        [...told].some((name) => {
            const [, id, rest] = /^actions\[([^\]]*)\](?:\.(.*))?$/.exec(name) ?? []
            return id !== undefined && called.get(id) === uid && (rest === undefined || rest === field)
        })
    called.set('a', 'a').set('b', 'b')

    for (const [place, value] of ours) {
        if (place === 'title') {
            const kept = end.title === value || overridden.has(place) || told.has('title')
            expect(kept, `${why}: our title ${value}, now ${end.title}; ${names}`).toBe(true)
            continue
        }
        const [uid, field] = place.split('.') as [string, 'label' | 'id']
        const item = found.get(uid)
        const kept = overridden.has(place) || (item ? item[field] === value : removed.has(uid))
        expect(kept || said(uid, field), `${why}: our ${place} ${value}; ${names}`).toBe(true)
    }
    for (const uid of added.ours) {
        const kept = found.has(uid) || taken.has(uid) || removed.has(uid) || said(uid)
        expect(kept, `${why}: our ${uid}; ${names}`).toBe(true)
    }
    for (const uid of taken.keys()) expect(found.has(uid), `${why}: removed ${uid}; ${names}`).toBe(false)
    for (const text of blocks) {
        expect(
            end.blocks.some((each) => each.text === text),
            `${why}: our block ${text}`
        ).toBe(true)
    }
    if (theirs.has('note')) expect(end.note, `${why}: their note`).toBe(theirs.get('note'))
    for (const [place, value] of theirs) {
        const [uid, field] = place.split('.') as [string, string]
        const item = found.get(uid)
        // Removed by us unseen, told, and then put back: it comes back as we had it.
        const owed = !dropped.has(uid) && !(everTaken.has(uid) && said(uid))
        if (field && item && owed) expect(item.style, `${why}: their ${place}`).toBe(value)
    }
    if (contested) return

    for (const uid of ['a', 'b', ...added.ours, ...added.theirs]) {
        expect(found.has(uid) || taken.has(uid), `${why}: ${uid} is gone; ${names}`).toBe(true)
    }
    if (order) {
        const kept = order.filter((uid) => uid === 'a' || uid === 'b')
        const now = end.actions.map((each) => each.uid).filter((uid) => uid === 'a' || uid === 'b')
        expect(now, `${why}: our order; ${names}`).toEqual(kept)
    }
    // Nothing is said of what only they wrote, unless we had taken the item away and put it back.
    const theirsOnly = [...told].filter(
        (name) => !everTaken.has(called.get(/\[([^\]]*)\]/.exec(name)?.[1] ?? '') ?? '')
    )
    expect(theirsOnly.join(), `${why}: said`).not.toMatch(/note|style/)
}

describe('saves that are lost or late, among others’ writes', () => {
    it('keeps what both sides wrote where each wrote its own, and doubles nothing', async () => {
        for (let seed = 1; seed <= 1500; seed += 1) await run(seed, false)
    }, 60_000)

    it('lets nothing of ours go without their having seen it, or a word', async () => {
        for (let seed = 1; seed <= 1500; seed += 1) await run(seed, true)
    }, 60_000)
})
