// SPDX-License-Identifier: Apache-2.0
// What an action's `notify` entries tell, and the change of one channel for one event, by example and by
// property: seeded, so that a failure can be run again.
import { describe, expect, it } from 'vitest'
import { keyed } from './draft-document.ts'
import { merge3 } from './draft-merge.ts'
import { isEntry, RUN_EVENTS, toldBy, withTick } from './notify-entries.ts'

const [asked, started, finished] = RUN_EVENTS as unknown as readonly [string, string, string]
const entry = (events: string[], channels: string[]) => ({ events, channels })
const told = (notify: readonly unknown[]) => [...toldBy(notify)].sort()

describe('what the entries tell', () => {
    it('is every channel of an entry for each of its events, over all entries', () => {
        const notify = [entry([started, finished], ['a']), entry([finished], ['a', 'b'])]

        expect(told(notify)).toEqual([`${finished} a`, `${finished} b`, `${started} a`])
    })

    it.each([
        ['no object', 'run.started'],
        ['events that are no list', { events: 'run.started', channels: ['a'] }],
        ['an event a run has not', entry(['release.ready'], ['a'])],
        ['no event', entry([], ['a'])],
        ['no channel', entry(['run.started'], [])],
        ['a channel that is no name', { events: [started], channels: [1] }],
        ['a channel that is empty', { events: [started], channels: [''] }],
        ['something more', { ...entry([started], ['a']), when: 'true' }]
    ])('passes over an entry with %s', (_, odd) => {
        expect(isEntry(odd)).toBe(false)
        expect(told([odd])).toEqual([])
    })
})

describe('a tick', () => {
    const tick = (notify: unknown[], event: string, channel: string, on: boolean) =>
        withTick(notify, event as never, channel, on)

    it('goes into an entry of the event alone, or of the channel alone', () => {
        expect(tick([entry([started], ['a'])], started, 'b', true)).toEqual([entry([started], ['a', 'b'])])
        expect(tick([entry([started], ['a', 'b'])], finished, 'a', true)).toEqual([
            entry([started], ['a', 'b']),
            entry([finished], ['a'])
        ])
        expect(tick([entry([started], ['a'])], finished, 'a', true)).toEqual([
            entry([started, finished], ['a'])
        ])
    })

    it('taken away splits the entry, which the rest of keeps', () => {
        expect(tick([entry([started, finished], ['a', 'b'])], finished, 'b', false)).toEqual([
            entry([started], ['a', 'b']),
            entry([finished], ['a'])
        ])
    })

    it('leaves what cannot be read where it was', () => {
        const odd = { events: 'all', channels: ['a'] }

        expect(tick([odd, entry([started], ['a'])], started, 'a', false)).toEqual([odd])
    })

    it('puts the entries together where there would be more than may be', () => {
        const nine = Array.from({ length: 9 }, (_, at) => entry([started], [`c${at}`]))
        const notify = [...nine, entry([asked, finished], ['x', 'y'])]

        const next = tick(notify, finished, 'y', false)

        expect(next.length).toBeLessThanOrEqual(3)
        expect(told(next)).toEqual(told(notify).filter((each) => each !== `${finished} y`))
    })
})

/** A small seeded generator (mulberry32), so that a failure can be run again. */
function random(seed: number) {
    let state = seed
    const next = () => {
        state = (state + 0x6d2b79f5) | 0
        let t = Math.imul(state ^ (state >>> 15), 1 | state)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    return (n: number) => Math.floor(next() * n)
}

describe('any tick of any entries', () => {
    it('changes what is told by that channel and event alone, within ten entries', () => {
        for (let seed = 0; seed < 3000; seed += 1) {
            const below = random(seed)
            const some = <T>(of: readonly T[]) => of.filter(() => below(2))
            const channels = ['a', 'b', 'c', 'd']
            const odd = { events: 'all', channels: ['a'] }
            const notify: unknown[] = Array.from({ length: below(11) }, () =>
                below(8) ? entry(some(RUN_EVENTS), some(channels)) : odd
            )
            const event = RUN_EVENTS[below(3)] as (typeof RUN_EVENTS)[number]
            const channel = channels[below(4)] as string
            const on = below(2) === 1

            const next = withTick(notify, event, channel, on)

            const cell = `${event} ${channel}`
            const wanted = new Set(toldBy(notify))
            if (on) wanted.add(cell)
            else wanted.delete(cell)
            expect([...toldBy(next)].sort(), `seed ${seed}`).toEqual([...wanted].sort())
            expect(
                next.filter((each) => !isEntry(each)),
                `seed ${seed}`
            ).toEqual(notify.filter((each) => !isEntry(each)))
            // Ten is all an action may have, unless what cannot be read takes them up.
            const unread = next.filter((each) => !isEntry(each)).length
            expect(next.length, `seed ${seed}`).toBeLessThanOrEqual(Math.max(10, unread + 3))
        }
    })
})

type Tick = readonly [event: string, channel: string, on: boolean]
interface Doc {
    actions: Array<{ id: string; notify: unknown[] }>
}

const ticks = (notify: readonly unknown[], all: readonly Tick[], keep: (next: unknown[]) => unknown[]) =>
    all.reduce<unknown[]>(
        (now, [event, channel, on]) => keep(withTick(now, event as never, channel, on)),
        [...notify]
    )
const after = (notify: readonly unknown[], all: readonly Tick[]) => ticks(notify, all, (next) => next)

/** Ours, as the draft holds it after its ticks, put on what another saved after theirs: both from one list. */
function atOnce(entries: readonly unknown[], ours: readonly Tick[], theirs: readonly Tick[]) {
    let next = 0
    const fresh = () => `k${next++}`
    const document = (notify: unknown) => JSON.parse(JSON.stringify({ actions: [{ id: 'ship', notify }] }))
    const base = keyed(document(entries), fresh) as Doc
    let mine = base
    ticks(entries, ours, (notify) => {
        const [action] = mine.actions
        mine = keyed({ actions: [{ ...action, notify }] }, fresh, mine) as Doc
        return mine.actions[0]?.notify as unknown[]
    })
    const out = merge3(base, mine, document(after(entries, theirs)), fresh)

    return { conflicts: out.conflicts, told: told((out.mine as Doc).actions[0]?.notify ?? []) }
}

describe('two people ticking at once', () => {
    it('says so where both untick in one entry', () => {
        const entries = [entry([started, finished], ['a', 'b'])]
        const out = atOnce(entries, [[finished, 'a', false]], [[finished, 'b', false]])

        expect(out.conflicts.map(({ name }) => name)).toEqual(['actions[ship].notify'])
    })

    it('loses no tick of either, and makes none, without a word', () => {
        const wrong: string[] = []
        const needless: string[] = []
        for (let seed = 0; seed < 4000; seed += 1) {
            const below = random(seed)
            const channels = ['a', 'b', 'c']
            const some = <T>(of: readonly T[]) => {
                const chosen = of.filter(() => below(2))
                return chosen.length ? chosen : [of[below(of.length)] as T]
            }
            // Now and then as many as may be, and more once one is split: they are then put together.
            const many = below(5) === 0
            const entries = Array.from({ length: many ? 9 + below(2) : below(4) }, () =>
                entry(some(RUN_EVENTS), some(channels))
            )
            const was = toldBy(entries)
            const tick = (): Tick => {
                const event = RUN_EVENTS[below(3)] as string
                const channel = channels[below(3)] as string
                return [event, channel, !was.has(`${event} ${channel}`)]
            }
            const [ours, theirs] = [1, 2].map(() => Array.from({ length: below(3) }, tick)) as [
                Tick[],
                Tick[]
            ]

            const out = atOnce(entries, ours, theirs)

            const [we, they] = [ours, theirs].map((all) => toldBy(after(entries, all))) as [
                Set<string>,
                Set<string>
            ]
            // What was told stays unless one of them unticked it, and what either ticked is told.
            const wanted = [...new Set([...was, ...we, ...they])].filter(
                (cell) => !was.has(cell) || (we.has(cell) && they.has(cell))
            )
            if (!out.conflicts.length && out.told.join() !== wanted.sort().join()) wrong.push(`seed ${seed}`)
            if (out.conflicts.length && (!ours.length || !theirs.length)) needless.push(`seed ${seed}`)
        }

        expect(wrong).toEqual([])
        expect(needless).toEqual([])
    })
})
