// SPDX-License-Identifier: Apache-2.0
// Putting what the person sees on a newer document from the server (04 §3.3). Objects are merged key by key,
// lists of objects item by item, everything else as one value. What only one side changed is kept; what both
// changed is ours, and told once with what theirs was.

import { identityOf } from '@grantgate/config-model'
import {
    arrange,
    claims,
    identical,
    isItemList,
    isObject,
    keyOf,
    keysIn,
    member,
    type Path,
    same,
    sameName,
    valueAt,
    withKey
} from './draft-document.ts'

export interface Conflict {
    /**
     * `changed` by both, ours kept; `they-removed` what we had changed, which is kept; `we-removed` what they
     * changed, which stays removed; `order`, both reordered, ours kept; `gone`, typed into what they had
     * removed, and not taken.
     */
    kind: 'changed' | 'they-removed' | 'we-removed' | 'order' | 'gone'
    path: Path
    /** The path with items named as the person knows them. */
    name: string
    /** What taking the other way writes at `path`; none where there is nothing to write. */
    other?: { value: unknown; after?: string[] } | { order: string[] }
    /** What it offers is ours, as typed: theirs moving on does not take it back. */
    typed?: boolean
}

/** An item someone else took away, kept for an edit still on its way to it. */
export interface Gone {
    path: Path
    name: string
    item: unknown
    /** Those that stood before it. */
    after: string[]
}

export interface Merged {
    /** `latest`, with our keys. */
    base: unknown
    mine: unknown
    conflicts: Conflict[]
    gone: Gone[]
}

interface At {
    path: Path
    name: string
    /** For an item: those that stand before it in theirs. */
    after?: string[]
    /** In an item that neither had before: both added it, under one name. */
    born?: boolean
}

const items = (value: unknown) => (isItemList(value) ? value : [])
const keys = (list: readonly unknown[]) => list.map((item) => keyOf(item) as string)
const below = (at: At, name: string): At => ({
    path: [...at.path, name],
    name: at.name ? `${at.name}.${name}` : name,
    ...(at.born && { born: true })
})
const within = (at: At, item: unknown, index: number): At => ({
    path: [...at.path, { key: keyOf(item) as string }],
    name: `${at.name}[${identityOf(item) ?? index}]`,
    ...(at.born && { born: true })
})

/** Where it is only a guess whether a save of ours arrived: what it was made over, and what it held. */
export interface Doubt {
    was: unknown
    sent: unknown
}

/**
 * What sort of thing an item with no name is, by the fields the schema tells such items apart by. A card, told
 * apart by its event, is named by it.
 */
const sortOf = (item: object) =>
    JSON.stringify(['type', 'kind', 'op'].map((field) => (item as Record<string, unknown>)[field]))

/**
 * `latest` as read, each list item given the key it has in what is held: that of the item of one of `bases`
 * that it reads as or is called like, or of one of ours that reads the same, or that we added or renamed to what
 * it is called. Any other is new. No key is given twice in the whole document.
 */
function rekey(
    latest: unknown,
    bases: unknown[],
    mine: unknown,
    fresh: () => string,
    used = new Set<string>()
): unknown {
    if (isObject(latest)) {
        return Object.fromEntries(
            Object.entries(latest).map(([name, inner]) => {
                const before = bases.map((base) => member(base, name))
                return [name, rekey(inner, before, member(mine, name), fresh, used)]
            })
        )
    }
    if (!isItemList(latest)) return latest

    const lists = bases.map(items)
    const [was, ours, known] = [lists[0] as object[], items(mine), lists.flat()]
    const { found, claim } = claims(latest, used)

    const called = new Map(was.map((each) => [keyOf(each), identityOf(each)]))

    claim(known, same)
    claim(known, sameName)
    // Those called nothing are taken in their order, sort by sort, where as many of a sort are left on each side:
    // only then can the order say which is which.
    const unnamed = (item: object) => identityOf(item) === undefined
    const spare = was.filter((each) => unnamed(each) && !used.has(keyOf(each) as string))
    const open = latest.filter((item, at) => unnamed(item) && found[at] === undefined)
    const many = (list: object[], sort: string) => list.filter((each) => sortOf(each) === sort).length
    const even = new Set(spare.map(sortOf).filter((sort) => many(spare, sort) === many(open, sort)))
    claim(spare, (item, each) => unnamed(item) && sortOf(item) === sortOf(each) && even.has(sortOf(each)))
    claim(ours, same)
    // What both added, or renamed, to one name is one item: where they differ in it is merged and told.
    claim(
        ours.filter((each) => called.get(keyOf(each)) !== identityOf(each)),
        sameName
    )

    return latest.map((item, at) => {
        const key = found[at] ?? fresh()
        const held = (list: object[]) => list.find((each) => keyOf(each) === key)
        return withKey(rekey(item, lists.map(held), held(ours), fresh, used), key)
    })
}

/** A list with something in it, none of which has a name to tell it by. */
const unnamedList = (value: unknown) =>
    isItemList(value) && value.length > 0 && value.every((item) => identityOf(item) === undefined)

/**
 * What two changes cannot be put together item by item, so that it is taken whole, and said where both changed
 * it. An action's `notify`: its entries have no name, and each tells its events by its channels, so that two
 * changes of one would tell what neither made, or bring back what one took out. And what both added: two
 * writings of one card would give every block of both, so a card is taken whole, as is a list with no names in
 * anything else both added.
 */
const whole = ({ path, born }: At, m: unknown, l: unknown) =>
    (path.length === 3 && path[0] === 'actions' && path[2] === 'notify') ||
    (born === true && ((path.length === 2 && path[0] === 'cards') || (unnamedList(m) && unnamedList(l))))

function merge(
    b: unknown,
    m: unknown,
    l: unknown,
    doubt: Doubt | undefined,
    at: At,
    told: Conflict[]
): unknown {
    if (same(m, l)) return m

    // In doubt each place is judged by itself, so an object or a list of items is never taken whole but for
    // those that cannot be put together at all.
    const taken = whole(at, m, l)
    const objects = !taken && isObject(m) && isObject(l)
    const lists = !taken && isItemList(m) && isItemList(l)
    if (!doubt || !(objects || lists)) {
        // Theirs holding just what we sent is ours there, whatever was judged of the save as a whole.
        const base = doubt && same(l, doubt.sent) ? doubt.sent : b
        // Theirs holding what our save changed: they put it back, or it never arrived. Not without a word.
        const undone = doubt !== undefined && same(l, doubt.was) && !same(doubt.sent, doubt.was)
        // A whole list is compared by what it holds: a tick and its untick may key it anew.
        const unchanged = taken ? same(m, base) : identical(m, base)
        if (!undone && unchanged) return l
        if (!undone && same(l, base)) return m
    }

    if (objects) {
        const [ours, theirs] = [m as Record<string, unknown>, l as Record<string, unknown>]
        const names = new Set([
            ...Object.keys(isObject(b) ? b : {}),
            ...Object.keys(ours),
            ...Object.keys(theirs)
        ])
        const entries = [...names].flatMap((name) => {
            const [was, we, they] = [b, m, l].map((side) => member(side, name))
            const sides = doubt && { was: member(doubt.was, name), sent: member(doubt.sent, name) }
            const value = merge(was, we, they, sides, below(at, name), told)
            return value === undefined ? [] : [[name, value]]
        })

        return Object.fromEntries(entries)
    }
    if (lists) return mergeList(b, m as object[], l as object[], doubt, at, told)

    const kind = m === undefined ? 'we-removed' : l === undefined ? 'they-removed' : 'changed'
    const other = { value: l, ...(at.after !== undefined && { after: at.after }) }
    told.push({ kind, path: at.path, name: at.name, other })

    return m
}

function mergeList(b: unknown, m: object[], l: object[], doubt: Doubt | undefined, at: At, told: Conflict[]) {
    const lists = [items(b), m, l, items(doubt?.was), items(doubt?.sent)]
    const [B, M, L, W, S] = lists.map((list) => new Map(list.map((item) => [keyOf(item) as string, item])))
    const [bk, mk, lk, wk, sk] = lists.map(keys) as [string[], string[], string[], string[], string[]]
    const result = new Map<string, unknown>()

    for (const key of new Set([...mk, ...lk, ...bk])) {
        const item = M?.get(key) ?? L?.get(key) ?? B?.get(key)
        const place = [mk, lk, bk].map((side) => side.indexOf(key)).find((index) => index >= 0) as number
        const here = within(at, item, place)

        if (lk.includes(key)) here.after = lk.slice(0, lk.indexOf(key))
        if (!bk.includes(key) && mk.includes(key) && lk.includes(key)) here.born = true

        const sides = doubt && { was: W?.get(key), sent: S?.get(key) }
        const value = merge(B?.get(key), M?.get(key), L?.get(key), sides, here, told)
        if (value !== undefined) result.set(key, withKey(value, key))
    }

    /** `a` as far as `c` has it too, to compare the order of what two lists share. */
    const shared = (a: string[], c: string[]) => a.filter((key) => c.includes(key)).join()
    const moved = (side: string[], from: string[]) => shared(side, from) !== shared(from, side)
    // As above, of the order: theirs is the one we sent, or the one our save changed.
    const from = doubt && !moved(lk, sk) ? sk : bk
    const undone = doubt !== undefined && !moved(lk, wk) && moved(sk, wk)
    const [we, they] = [moved(mk, from), moved(lk, from)]

    if (((we && they) || undone) && moved(mk, lk)) {
        told.push({ kind: 'order', path: at.path, name: at.name, other: { order: lk } })
    }

    const [first, second] = they && !we && !undone ? [lk, mk] : [mk, lk]

    return arrange(first, second, (key) => result.has(key)).map((key) => result.get(key))
}

/** The items of `before` whose keys are not `left`, the outermost ones. */
function missing(before: unknown, left: Set<string>, at: At, into: Gone[]) {
    if (isItemList(before)) {
        before.forEach((item, index) => {
            const here = within(at, item, index)

            if (left.has(keyOf(item) as string)) missing(item, left, here, into)
            else into.push({ path: here.path, name: here.name, item, after: keys(before.slice(0, index)) })
        })
    } else if (isObject(before)) {
        for (const [name, inner] of Object.entries(before)) missing(inner, left, below(at, name), into)
    }

    return into
}

/**
 * Ours put on the server's `latest`. `base` is what the server holds as far as we know: where a save of ours got
 * no answer, that save if it is taken to have arrived. `doubt` is given where that is only a guess.
 */
export function merge3(
    base: unknown,
    mine: unknown,
    latest: unknown,
    fresh: () => string,
    doubt?: Doubt
): Merged {
    const next = rekey(latest, doubt ? [base, doubt.was, doubt.sent] : [base], mine, fresh)
    const conflicts: Conflict[] = []
    const root = { path: [], name: '' }
    const merged = merge(base, mine, next, doubt, root, conflicts)

    return { base: next, mine: merged, conflicts, gone: missing(mine, keysIn(merged), root, []) }
}

/**
 * Whether `latest` holds something that of the two only `sent` has: a value it wrote, or a name it gave. What it
 * took away shows nothing, as anyone may have taken that away.
 */
export function carries(latest: unknown, sent: unknown, was: unknown): boolean {
    if (latest === undefined || same(sent, was)) return false
    if (isItemList(sent) && isItemList(latest)) {
        const like = (list: unknown, item: object) =>
            items(list).find((each) => same(each, item)) ?? items(list).find((each) => sameName(each, item))

        return sent.some((item) => carries(like(latest, item), item, like(was, item)))
    }
    if (!isObject(sent)) return same(latest, sent)

    return Object.keys(sent).some((name) => carries(member(latest, name), sent[name], member(was, name)))
}

/**
 * Whether the place a conflict is about says something else in `now` than in `was`, of a list's order only
 * where what both hold stands: what the conflict offers is then no longer theirs.
 */
export function overtaken({ kind, path }: Conflict, was: unknown, now: unknown) {
    const [before, after] = [valueAt(was, path), valueAt(now, path)]
    if (kind !== 'order') return !same(before, after)

    const [x, y] = [keys(items(before)), keys(items(after))]

    return x.filter((key) => y.includes(key)).join() !== y.filter((key) => x.includes(key)).join()
}
