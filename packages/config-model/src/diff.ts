// SPDX-License-Identifier: Apache-2.0
// Field-level diff and 3-way merge of config documents (.plan/03 §19.2, §19.4). Array items are matched by
// identity (`id`, `key`, `name`; cards by event + channel + release types), never by index, so moving or
// inserting an item does not show every later item as changed.

import { canonicalJson } from './canonical.ts'
import { identityOf } from './issues.ts'
import { cloneJson } from './json.ts'

/** A key in an object, or an array item by identity. */
export type DiffSegment = string | { id: string }

export type Change =
    | { op: 'add'; path: string; pointer: DiffSegment[]; value: unknown; after?: string | null }
    | { op: 'remove'; path: string; pointer: DiffSegment[]; value: unknown }
    | { op: 'replace'; path: string; pointer: DiffSegment[]; from: unknown; to: unknown }
    | { op: 'reorder'; path: string; pointer: DiffSegment[]; from: string[]; to: string[] }

type Json = unknown

const isObject = (value: Json): value is Record<string, Json> =>
    value !== null && typeof value === 'object' && !Array.isArray(value)

const same = (a: Json, b: Json) => a === b || canonicalJson(a) === canonicalJson(b)

const itemIdentity = identityOf

/** Identities of an array, or undefined when it cannot be matched by identity (scalars, missing or repeated ids). */
function identities(list: Json[]): string[] | undefined {
    const ids = list.map(itemIdentity)

    if (ids.some((id) => id === undefined) || new Set(ids).size !== ids.length) {
        return undefined
    }

    return ids as string[]
}

export function formatPointer(pointer: readonly DiffSegment[]): string {
    return pointer
        .map((segment, index) =>
            typeof segment === 'string' ? (index === 0 ? segment : `.${segment}`) : `[${segment.id}]`
        )
        .join('')
}

function walk(before: Json, after: Json, pointer: DiffSegment[], out: Change[]): void {
    if (same(before, after)) {
        return
    }

    const path = formatPointer(pointer)

    if (isObject(before) && isObject(after)) {
        const keys = [
            ...Object.keys(before),
            ...Object.keys(after).filter((key) => !Object.hasOwn(before, key))
        ]

        for (const key of keys) {
            const inBefore = Object.hasOwn(before, key) && before[key] !== undefined
            const inAfter = Object.hasOwn(after, key) && after[key] !== undefined
            const child = [...pointer, key]

            if (inBefore && !inAfter) {
                out.push({ op: 'remove', path: formatPointer(child), pointer: child, value: before[key] })
            } else if (!inBefore && inAfter) {
                out.push({ op: 'add', path: formatPointer(child), pointer: child, value: after[key] })
            } else if (inBefore && inAfter) {
                walk(before[key], after[key], child, out)
            }
        }

        return
    }

    if (Array.isArray(before) && Array.isArray(after)) {
        const beforeIds = identities(before)
        const afterIds = identities(after)

        if (beforeIds && afterIds && (before.length > 0 || after.length > 0)) {
            const afterSet = new Set(afterIds)
            const beforeSet = new Set(beforeIds)

            beforeIds.forEach((id, index) => {
                const child = [...pointer, { id }]
                if (!afterSet.has(id)) {
                    out.push({
                        op: 'remove',
                        path: formatPointer(child),
                        pointer: child,
                        value: before[index]
                    })
                } else {
                    walk(before[index], after[afterIds.indexOf(id)], child, out)
                }
            })

            // Reorder before adding, so each new item lands after the item it follows in the new list.
            const keptBefore = beforeIds.filter((id) => afterSet.has(id))
            const keptAfter = afterIds.filter((id) => beforeSet.has(id))

            if (keptBefore.join('\u0000') !== keptAfter.join('\u0000')) {
                out.push({ op: 'reorder', path, pointer, from: keptBefore, to: keptAfter })
            }

            afterIds.forEach((id, index) => {
                if (!beforeSet.has(id)) {
                    const child = [...pointer, { id }]
                    out.push({
                        op: 'add',
                        path: formatPointer(child),
                        pointer: child,
                        value: after[index],
                        after: index === 0 ? null : (afterIds[index - 1] as string)
                    })
                }
            })

            return
        }
    }

    out.push({ op: 'replace', path, pointer, from: before, to: after })
}

export function diffConfig(before: Json, after: Json): Change[] {
    const out: Change[] = []
    walk(before, after, [], out)
    return out
}

// ── apply ──────────────────────────────────────────────────────────────────────────────────────────

const segmentKey = (segment: DiffSegment) => (typeof segment === 'string' ? `.${segment}` : `[${segment.id}]`)

function child(container: Json, segment: DiffSegment): Json {
    if (typeof segment === 'string') {
        return isObject(container) ? container[segment] : undefined
    }

    return Array.isArray(container) ? container.find((item) => itemIdentity(item) === segment.id) : undefined
}

export class ApplyError extends Error {}

/** Applies changes to a copy of the document. Throws ApplyError if a change's parent no longer exists. */
export function applyChanges(document: Json, changes: readonly Change[]): Json {
    const root = cloneJson(document)

    for (const change of changes) {
        if (change.pointer.length === 0) {
            throw new ApplyError('Cannot replace the whole document through a change')
        }

        const parent = change.pointer.slice(0, -1).reduce<Json>((node, segment) => child(node, segment), root)
        const last = change.pointer[change.pointer.length - 1] as DiffSegment

        if (parent === undefined || parent === null || typeof parent !== 'object') {
            throw new ApplyError(`Nothing at ${formatPointer(change.pointer.slice(0, -1))}`)
        }

        if (change.op === 'reorder') {
            const list = child(parent, last)
            if (!Array.isArray(list)) {
                throw new ApplyError(`No list at ${change.path}`)
            }
            const rank = new Map(change.to.map((id, index) => [id, index]))
            const ranked = list.filter((item) => rank.has(itemIdentity(item) as string))
            ranked.sort(
                (a, b) =>
                    (rank.get(itemIdentity(a) as string) ?? 0) - (rank.get(itemIdentity(b) as string) ?? 0)
            )
            let next = 0
            const reordered = list.map((item) =>
                rank.has(itemIdentity(item) as string) ? ranked[next++] : item
            )
            list.splice(0, list.length, ...reordered)
            continue
        }

        if (typeof last === 'string') {
            if (!isObject(parent)) {
                throw new ApplyError(`No object at ${formatPointer(change.pointer.slice(0, -1))}`)
            }
            if (change.op === 'remove') {
                delete parent[last]
            } else {
                parent[last] = cloneJson(change.op === 'add' ? change.value : change.to)
            }
            continue
        }

        if (!Array.isArray(parent)) {
            throw new ApplyError(`No list at ${formatPointer(change.pointer.slice(0, -1))}`)
        }

        const index = parent.findIndex((item) => itemIdentity(item) === last.id)

        if (change.op === 'remove') {
            if (index >= 0) {
                parent.splice(index, 1)
            }
        } else if (change.op === 'replace') {
            if (index < 0) {
                throw new ApplyError(`No item at ${change.path}`)
            }
            parent[index] = cloneJson(change.to)
        } else if (index < 0) {
            const previous = change.after
                ? parent.findIndex((item) => itemIdentity(item) === change.after)
                : -1
            parent.splice(
                change.after === null ? 0 : previous >= 0 ? previous + 1 : parent.length,
                0,
                cloneJson(change.value)
            )
        }
    }

    return root
}

// ── 3-way merge ────────────────────────────────────────────────────────────────────────────────────

export interface Conflict {
    path: string
    ours: Change
    theirs: Change
}

const keyOf = (pointer: readonly DiffSegment[]) => pointer.map(segmentKey).join('')

/** True when one pointer is the other or lies inside it, comparing whole segments (`freeze` ≠ `freezeDates`). */
function within(a: readonly DiffSegment[], b: readonly DiffSegment[]): boolean {
    const shorter = a.length <= b.length ? a : b
    const longer = shorter === a ? b : a
    return shorter.every((segment, index) => segmentKey(segment) === segmentKey(longer[index] as DiffSegment))
}

function overlaps(a: Change, b: Change): boolean {
    // A reorder only clashes with another reorder of the same list: item edits keep working after a move.
    if (a.op === 'reorder' || b.op === 'reorder') {
        return a.op === 'reorder' && b.op === 'reorder' && keyOf(a.pointer) === keyOf(b.pointer)
    }

    return within(a.pointer, b.pointer)
}

const result = (change: Change) =>
    change.op === 'remove'
        ? undefined
        : change.op === 'add'
          ? change.value
          : change.op === 'replace'
            ? change.to
            : change.to

/**
 * Rebases a draft (`ours`) onto a newer published revision (`theirs`), both started from `base`. Changes
 * made on only one side merge; the same path changed differently on both sides is a conflict for the user
 * to resolve (D-03.1).
 */
export function mergeConfig(base: Json, ours: Json, theirs: Json): { merged?: Json; conflicts: Conflict[] } {
    const mine = diffConfig(base, ours)
    const incoming = diffConfig(base, theirs)
    const conflicts: Conflict[] = []
    const apply: Change[] = []

    for (const change of incoming) {
        const clash = mine.filter((own) => overlaps(own, change))

        if (clash.length === 0) {
            apply.push(change)
            continue
        }

        const identical = clash.every(
            (own) =>
                keyOf(own.pointer) === keyOf(change.pointer) &&
                own.op === change.op &&
                same(result(own), result(change))
        )

        if (!identical) {
            conflicts.push(...clash.map((own) => ({ path: change.path, ours: own, theirs: change })))
        }
    }

    if (conflicts.length > 0) {
        return { conflicts }
    }

    return { merged: applyChanges(ours, apply), conflicts: [] }
}
