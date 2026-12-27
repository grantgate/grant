// SPDX-License-Identifier: Apache-2.0
// merge3 by property: whatever both sides did to a draft, seeded so that a failure can be run again.

import { describe, expect, it } from 'vitest'
import { keyed, keyOf, valueAt, withValue } from './draft-document.ts'
import { merge3 } from './draft-merge.ts'

type Item = Record<string, unknown>
type Doc = Record<string, unknown> & { actions: Item[] }

const counter = () => {
    let count = 0
    return () => `k${++count}`
}
/** As the server has it: without the keys. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value))

/** A small seeded generator (mulberry32), so that a failure can be run again. */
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
        shuffle: <T>(list: T[]) =>
            list
                .map((each) => [next(), each] as const)
                .sort((a, b) => a[0] - b[0])
                .map((pair) => pair[1])
    }
}

const FIELDS = ['label', 'style', 'fromALaterGrant', 'added']

type Roll = ReturnType<typeof random>
type Side = 'our' | 'their'

/** Fields written, taken out, or set to nothing, which says the same. */
function touch(roll: Roll, item: Item, side: Side) {
    const out: Item = { ...item }
    for (const field of FIELDS) {
        const dice = roll.below(100)
        if (dice < 12) out[field] = `${side}${roll.below(2)}`
        else if (dice < 18) delete out[field]
        else if (dice < 24) out[field] = undefined
    }
    return out
}

/** Items removed, some next to each other, changed, added under names both may pick, and reordered. */
function edited(roll: Roll, list: Item[], change: (item: Item) => Item, fresh: () => Item) {
    const from = roll.below(list.length + 1)
    const to = roll.chance(0.2) ? from + 2 : from
    let out = list.filter((_, at) => !(roll.chance(0.15) || (at >= from && at < to))).map(change)

    for (const name of ['n0', 'n1']) {
        // Both adding one name add one item: `uid` says so.
        if (roll.chance(0.25)) out.splice(roll.below(out.length + 1), 0, { ...fresh(), uid: name, name })
    }
    if (roll.chance(0.25)) out = roll.shuffle(out)

    return out
}

/** One side's edits. Ours may rename alone: theirs is told apart by names, so to it a rename is a new item. */
function edit(roll: Roll, doc: Doc, side: Side, renamedByBoth: Set<unknown>): Doc {
    const inputs = (list: Item[]) =>
        edited(
            roll,
            list,
            (each) => touch(roll, each, side),
            () => ({ label: side })
        ).map(({ name, ...each }) => (name === undefined ? each : { key: name, ...each }))

    const actions = edited(
        roll,
        doc.actions,
        (each) => {
            const out = touch(roll, each, side)
            if (roll.chance(0.5)) out.inputs = inputs(each.inputs as Item[])
            if (renamedByBoth.has(each.uid)) out.id = `${each.id}-both`
            else if (side === 'our' && roll.chance(0.15)) out.id = `${each.id}-ours`
            return out
        },
        () => ({ label: side, inputs: [] })
    ).map(({ name, ...each }) => (name === undefined ? each : { id: name, ...each }))

    return { ...doc, title: roll.chance(0.2) ? side : doc.title, actions }
}

/** A copy of one item, its nested items with it, put anywhere: an edit of its own, as in the builder. */
function duplicate(roll: Roll, doc: Doc, side: Side): Doc {
    const copied = doc.actions[roll.below(doc.actions.length * 3 + 1)]
    if (!copied) return doc

    const copy = { ...copied, uid: `${side}-copy`, id: `${side}-copy` }

    return { ...doc, actions: doc.actions.toSpliced(roll.below(doc.actions.length + 1), 0, copy) }
}

const by = (list: unknown) => new Map(((list ?? []) as Item[]).map((each) => [each.uid as string, each]))
const said = (side: unknown) => JSON.stringify(plain(side ?? null))

/** What a list should be after the merge, and what should be told of it. */
function expectList(lists: unknown[], at: string, expected: string[], why: string) {
    const [start, mine, latest, result] = lists as [Item[], Item[], Item[], Item[]]
    const [B, M, L, R] = [by(start), by(mine), by(latest), by(result)]
    const names = result.map((each) => each.id ?? each.key)

    expect(R.size, `${why}: ${at} doubled`).toBe(result.length)
    expect(new Set(names).size, `${why}: ${at} two of a name, ${names.join()}`).toBe(names.length)

    for (const uid of new Set([...B.keys(), ...M.keys(), ...L.keys()])) {
        const [b, m, l, r] = [B.get(uid), M.get(uid), L.get(uid), R.get(uid)]
        const name = at === 'actions' ? uid : `${at}.${uid}`

        if (b && (!m || !l)) {
            const left = m ?? l
            const changed = left !== undefined && said(left) !== said(b)
            // Removed by one. Removed stays unless we changed it; theirs changing what we removed is told.
            expect(r === undefined, `${why}: removal of ${name}`).toBe(!m || !changed)
            if (changed) expected.push(m ? `they-removed ${name}` : `we-removed ${name}`)
            continue
        }
        if (!m || !l) {
            expect(said(r), `${why}: added ${name}`).toBe(said(m ?? l))
            continue
        }
        for (const field of new Set([...FIELDS, 'id', 'key'])) {
            const [was, we, they] = [b?.[field], m[field], l[field]]
            const want = we === was ? they : we
            expect(r?.[field], `${why}: ${name}.${field}`).toBe(want)
            const kind = we === undefined ? 'we-removed' : they === undefined ? 'they-removed' : 'changed'
            if (we !== was && they !== was && we !== they) expected.push(`${kind} ${name}.${field}`)
        }
        if (m.inputs || l.inputs) {
            expectList([b?.inputs ?? [], m.inputs, l.inputs, r?.inputs], `${name}.inputs`, expected, why)
        }
    }

    const shared = (a: Item[], c: Item[]) =>
        a
            .map((each) => each.uid)
            .filter((uid) => by(c).has(uid as string))
            .join()
    const moved = (side: Item[]) => shared(side, start) !== shared(start, side)
    const [we, they] = [moved(mine), moved(latest)]
    const order = they && !we ? latest : mine

    expect(shared(result, order), `${why}: ${at} order`).toBe(shared(order, result))
    if (we && they && shared(mine, latest) !== shared(latest, mine)) expected.push(`order ${at}`)
}

/** Every item of a document, at any depth. */
function itemsOf(value: unknown): object[] {
    if (Array.isArray(value)) return value.flatMap((each) => [each as object, ...itemsOf(each)])
    return value && typeof value === 'object' ? Object.values(value).flatMap(itemsOf) : []
}

describe('putting ours on a newer document, whatever both did', () => {
    // `uid` is the test's own name for an item: merge3 does not read it as anything.
    it('loses nothing one side changed, doubles nothing, and tells once what both changed', () => {
        for (let seed = 1; seed <= 4000; seed += 1) {
            const roll = random(seed)
            const why = `seed ${seed}`
            const start: Doc = {
                title: 'T',
                actions: Array.from({ length: roll.below(5) }, (_, i) => ({
                    uid: `u${i}`,
                    id: `a${i}`,
                    label: `L${i}`,
                    style: 's',
                    inputs: Array.from({ length: roll.below(3) }, (_, j) => ({
                        uid: `i${j}`,
                        key: `k${j}`,
                        label: 'in'
                    }))
                }))
            }
            const fresh = counter()
            const base = keyed(start, fresh) as Doc
            const renamedByBoth = new Set(
                start.actions.filter(() => roll.chance(0.1)).map((each) => each.uid)
            )
            const typed = keyed(edit(roll, base, 'our', renamedByBoth), fresh, base) as Doc
            const mine = keyed(duplicate(roll, typed, 'our'), fresh, typed) as Doc
            const latest = plain(duplicate(roll, edit(roll, start, 'their', renamedByBoth), 'their'))
            const out = merge3(base, mine, latest, fresh)
            const result = out.mine as Doc

            const keys = itemsOf(result).map(keyOf)
            expect(new Set(keys).size, `${why}: a key twice`).toBe(keys.length)

            // Renamed by them and removed by us, it is a new item to the merge.
            const uids = by(mine.actions)
            const known: Doc = {
                ...start,
                actions: start.actions.filter(
                    (each) =>
                        !renamedByBoth.has(each.uid) ||
                        uids.has(each.uid as string) ||
                        !by(latest.actions).has(each.uid as string)
                )
            }
            const expected: string[] = []
            expectList(
                [known.actions, mine.actions, latest.actions, result.actions],
                'actions',
                expected,
                why
            )

            const [was, we, they] = [start.title, mine.title, latest.title]
            expect(result.title, `${why}: title`).toBe(we === was ? they : we)
            if (we !== was && they !== was && we !== they) expected.push('changed title')

            // Each conflict named by the test's own names.
            const uidOf = new Map(
                [base, mine, out.base].flatMap(itemsOf).map((each) => [keyOf(each), (each as Item).uid])
            )
            const conflicts = out.conflicts.map(({ kind, path }) => {
                const where = path.map((step) => (typeof step === 'string' ? step : uidOf.get(step.key)))
                return `${kind} ${(where.length > 1 ? where.slice(1) : where).join('.')}`
            })
            expect(conflicts.sort(), `${why}: told`).toEqual(expected.sort())

            // Each offer, taken, gives theirs; an item put back stands behind the nearest it stood behind.
            for (const { kind, path, other } of out.conflicts) {
                if (!other || 'order' in other) continue
                const taken = withValue(result, path, other.value, other.after)
                expect(said(valueAt(taken, path)), `${why}: taking ${kind}`).toBe(
                    said(valueAt(out.base, path))
                )

                // A field rather than an item: nothing to place.
                if (kind !== 'we-removed' || typeof path.at(-1) === 'string') continue
                const list = path.slice(0, -1)
                const theirs = (valueAt(out.base, list) as object[]).map(keyOf)
                const now = (valueAt(taken, list) as object[]).map(keyOf)
                const key = (path.at(-1) as { key: string }).key
                const near = theirs.slice(0, theirs.indexOf(key)).findLast((each) => now.includes(each))
                expect(now[now.indexOf(key) - 1], `${why}: where ${kind}`).toBe(near)
            }
        }
    }, 60_000)
})
