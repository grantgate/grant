// SPDX-License-Identifier: Apache-2.0
// The draft's document as the builder holds it (04 §3.3). Each item of a list carries a key of its own, which
// never changes and is never sent, so that an item renamed, left without a name, or sharing one for a moment
// is still found. Values are changed by a path of object keys and item keys, and nothing is changed in place.

import { canonicalJson, identityOf } from '@grantgate/config-model'

/** A symbol goes with an item through a spread, and is left out of JSON. */
const KEY = Symbol('draft item')

/** A key of an object, or the item of a list with this key. */
export type Step = string | { key: string }
export type Path = readonly Step[]

export const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
export const isItemList = (value: unknown): value is Record<string, unknown>[] =>
    Array.isArray(value) && value.every(isObject)
/** What `value` itself holds under `name`: nothing of what every object has, as under `constructor`. */
export const member = (value: unknown, name: string) =>
    isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined

export const keyOf = (item: unknown) => (item as { [KEY]?: string } | null | undefined)?.[KEY]
export const withKey = <T>(item: T, key: string): T => ({ ...item, [KEY]: key })

export const sameName = (a: object, b: object) =>
    identityOf(a) !== undefined && identityOf(a) === identityOf(b)

/**
 * Keys for those of `list` that have none, taken from items held: each claim gives an item still without one the
 * key of the first of `from` that `is` it, and no key in `used` is given.
 */
export function claims(list: readonly object[], used: Set<string>) {
    const found: (string | undefined)[] = list.map(() => undefined)
    const claim = (from: readonly object[], is: (item: object, each: object) => boolean) => {
        list.forEach((item, at) => {
            if (found[at] !== undefined || keyOf(item) !== undefined) return
            const match = from.find((each) => !used.has(keyOf(each) as string) && is(item, each))
            if (!match) return
            found[at] = keyOf(match) as string
            used.add(found[at])
        })
    }

    return { found, claim }
}

type Visit = (item: object, key: string, list: string) => void

/** Each keyed item in `value`, at any depth, with the list it stands in. */
function eachItem(value: unknown, visit: Visit, at = '') {
    if (Array.isArray(value)) {
        for (const item of value) {
            const key = keyOf(item)
            if (key !== undefined) visit(item as object, key, at)
            eachItem(item, visit, `${at}[${key}]`)
        }
    } else if (isObject(value)) {
        for (const [name, inner] of Object.entries(value)) eachItem(inner, visit, `${at}.${name}`)
    }
}

export function keysIn(value: unknown) {
    const keys = new Set<string>()
    eachItem(value, (_, key) => keys.add(key))
    return keys
}

/**
 * `value` with a key for every list item, each its own in the whole of `value`. Of two that hold one, it stays
 * with the one that stands where it did in `before` and is what it was there, or else is called the same: the
 * other is a copy, and it and what is in it get new ones. One without a key, as in a list written as plain
 * JSON, takes that of its match in the same list of `before`: the same content, else the same name.
 */
export function keyed(value: unknown, fresh: () => string, before?: unknown): unknown {
    const was = new Map<string, { item: object; list: string }>()
    const lists = new Map<string, object[]>()
    eachItem(before, (item, key, list) => {
        was.set(key, { item, list })
        lists.set(list, [...(lists.get(list) ?? []), item])
    })
    // Keys of which an item still stands where it did: no item elsewhere takes them.
    const settled = new Set<string>()
    eachItem(value, (_, key, list) => was.get(key)?.list === list && settled.add(key))
    const taken = new Set<string>()
    const held = keysIn(value)

    const rank = (item: object) => {
        const old = was.get(keyOf(item) as string)?.item
        if (old === item) return 2

        return old && identityOf(old) === identityOf(item) ? 1 : 0
    }

    const walk = (value: unknown, at: string): unknown => {
        if (Array.isArray(value)) {
            if (!isItemList(value)) return value

            const keeper = new Map<string, object>()
            for (const item of value) {
                const key = keyOf(item)
                if (key === undefined || taken.has(key)) continue
                if (settled.has(key) && was.get(key)?.list !== at) continue
                const other = keeper.get(key)
                if (!other || rank(item) > rank(other)) keeper.set(key, item)
            }

            const { found, claim } = claims(value, held)
            claim(lists.get(at) ?? [], same)
            claim(lists.get(at) ?? [], sameName)

            const out = value.map((item, index) => {
                const own = keyOf(item)
                // The same object listed twice keeps it once.
                const keeps = own !== undefined && keeper.get(own) === item && !taken.has(own)
                const key = keeps ? own : (found[index] ?? fresh())
                taken.add(key)
                const inner = walk(item, `${at}[${key}]`) as Record<string, unknown>

                return keyOf(inner) === key ? inner : withKey(inner, key)
            })

            return out.every((item, i) => item === value[i]) ? value : out
        }
        if (!isObject(value)) return value

        const entries = Object.entries(value).map(
            ([name, inner]) => [name, walk(inner, `${at}.${name}`)] as const
        )
        if (entries.every(([name, inner]) => inner === value[name])) return value

        const out = Object.fromEntries(entries)
        const key = keyOf(value)

        return key === undefined ? out : withKey(out, key)
    }

    return walk(value, '')
}

/** Where the item with `key` stands in `value`, if it is there. */
export function pathOf(value: unknown, key: string): Path | undefined {
    const inner: [Step | undefined, unknown][] = Array.isArray(value)
        ? value.map((item) => {
              const own = keyOf(item)
              return [own === undefined ? undefined : { key: own }, item]
          })
        : isObject(value)
          ? Object.entries(value)
          : []

    for (const [step, each] of inner) {
        if (step === undefined) continue
        if (typeof step !== 'string' && step.key === key) return [step]
        const rest = pathOf(each, key)
        if (rest) return [step, ...rest]
    }

    return undefined
}

export function valueAt(document: unknown, path: Path): unknown {
    let current = document

    for (const step of path) {
        if (typeof step !== 'string') {
            current = Array.isArray(current) ? current.find((item) => keyOf(item) === step.key) : undefined
        } else {
            current = member(current, step)
        }
    }

    return current
}

/** Whether `step` can be taken into `value`: a name into an object, an item into a list, or into nothing. */
const enters = (value: unknown, step: Step) =>
    value === undefined || value === null || (typeof step === 'string' ? isObject(value) : isItemList(value))

/** Whether each step of `path` finds what it can be taken into. */
export const fits = (document: unknown, path: Path) =>
    path.every((step, i) => enters(valueAt(document, path.slice(0, i)), step))

/**
 * A copy of `document` holding `value` at `path`, the rest shared; undefined removes it. A list item that is
 * not there goes behind the nearest still there of those `after` names, which stood before it; in front if none
 * is, and last without `after`. Nothing is made inside an item that is not there, and what is there is never
 * turned into something else to step into it.
 */
export function withValue(document: unknown, path: Path, value: unknown, after?: readonly string[]): unknown {
    const [step, ...rest] = path

    if (step === undefined) return value
    if (!enters(document, step)) return document

    if (typeof step === 'string') {
        const object = isObject(document) ? document : {}

        // Nothing to remove, and nothing is made to remove it from.
        if (value === undefined && !Object.hasOwn(object, step)) return document
        if (value === undefined && rest.length === 0) {
            const { [step]: _removed, ...left } = object
            return left
        }

        return { ...object, [step]: withValue(member(object, step), rest, value, after) }
    }

    const list: unknown[] = Array.isArray(document) ? document : []
    const at = list.findIndex((item) => keyOf(item) === step.key)

    // Nothing is made inside an item that is not there, and there is nothing of it to remove.
    if (at < 0 && (rest.length > 0 || value === undefined)) return document
    if (rest.length > 0) {
        return list.map((item, index) => (index === at ? withValue(item, rest, value, after) : item))
    }
    if (value === undefined) return list.filter((_, index) => index !== at)

    const item = withKey(value, step.key)
    if (at >= 0) return list.map((each, index) => (index === at ? item : each))

    const near = after?.findLast((key) => list.some((each) => keyOf(each) === key))
    const behind = near === undefined ? -1 : list.findIndex((each) => keyOf(each) === near)
    const to = after === undefined ? list.length : behind + 1

    return [...list.slice(0, to), item, ...list.slice(to)]
}

/** Whether two values say the same, however their keys are ordered: Postgres does not keep the order. */
export const same = (a: unknown, b: unknown) =>
    a === b || (a !== undefined && b !== undefined && canonicalJson(a) === canonicalJson(b))

/** Whether two values say the same of items with the same keys. */
export function identical(a: unknown, b: unknown): boolean {
    if (a === b) return true
    if (Array.isArray(a) && Array.isArray(b)) {
        return (
            a.length === b.length &&
            a.every((item, i) => keyOf(item) === keyOf(b[i]) && identical(item, b[i]))
        )
    }
    if (!isObject(a) || !isObject(b)) return false

    // A member set to nothing is one that is not there.
    const defined = (of: Record<string, unknown>) => Object.keys(of).filter((name) => of[name] !== undefined)
    const names = defined(a)

    return names.length === defined(b).length && names.every((name) => identical(a[name], b[name]))
}

export const samePath = (a: Path, b: Path) =>
    a.length === b.length &&
    a.every((step, i) => {
        const other = b[i]
        return typeof step === 'string' ? step === other : typeof other === 'object' && other.key === step.key
    })

/** `first`, with what only `second` lists put behind what it stands behind there. Only what `has` says. */
export function arrange(first: readonly string[], second: readonly string[], has: (key: string) => boolean) {
    const out = first.filter(has)

    second.forEach((key, at) => {
        if (!has(key) || out.includes(key)) return

        const before = second.slice(0, at).findLast((each) => out.includes(each))
        out.splice(before === undefined ? 0 : out.indexOf(before) + 1, 0, key)
    })

    return out
}

/** The texts of what should be a list of them. */
export const strings = (value: unknown) =>
    Array.isArray(value) ? value.filter((each): each is string => typeof each === 'string') : []
