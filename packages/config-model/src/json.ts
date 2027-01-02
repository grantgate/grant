// SPDX-License-Identifier: Apache-2.0
// Small helpers for JSON documents. This package targets plain ES2023 (no DOM or Node types), so the Web
// APIs it relies on, which browsers, Node and Workers all provide, are typed here.

/** A key of a value that may be anything. */
export const field = (value: unknown, name: string) =>
    value && typeof value === 'object' ? (value as Record<string, unknown>)[name] : undefined

/** A list in a value that may be anything; empty where there is none. */
export const list = (value: unknown, name: string) => {
    const found = field(value, name)

    return Array.isArray(found) ? found : []
}

/** Deep copy of a JSON value. Config documents hold only JSON, so a round trip is exact. */
export const cloneJson = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)))

const { TextEncoder: Encoder } = globalThis as unknown as {
    TextEncoder: new () => { encode(text: string): Uint8Array }
}

export const utf8 = (text: string): Uint8Array => new Encoder().encode(text)

/** UTF-8 byte length of compact JSON as stored by the config repositories. */
export const jsonByteLength = (value: unknown): number => utf8(JSON.stringify(value)).byteLength

/** What a visitor of `walkJson` answers: `skip` leaves a value's children out, `stop` ends the walk. */
export type WalkStep = 'skip' | 'stop' | undefined

/**
 * Visits a JSON value and everything in it, depth first in document order, without recursion. The path
 * given to `visit` is one shared array, changed as the walk moves: copy it to keep it. Nothing is copied
 * per value, so the cost is the number of values visited, which a visitor can bound by stopping.
 */
export function walkJson(
    root: unknown,
    visit: (value: unknown, path: ReadonlyArray<string | number>) => WalkStep | void
): void {
    const path: Array<string | number> = []
    const frames: Array<{ value: object; keys: string[] | null; next: number; length: number }> = []
    const enter = (value: unknown) => {
        if (value !== null && typeof value === 'object') {
            const keys = Array.isArray(value) ? null : Object.keys(value)

            frames.push({ value, keys, next: 0, length: keys ? keys.length : (value as unknown[]).length })
            return true
        }

        return false
    }

    const first = visit(root, path)

    if (first === 'stop' || first === 'skip' || !enter(root)) {
        return
    }

    while (frames.length > 0) {
        const frame = frames[frames.length - 1] as (typeof frames)[number]

        if (frame.next >= frame.length) {
            frames.pop()
            path.pop()
            continue
        }

        const at = frame.next++
        const key = frame.keys ? (frame.keys[at] as string) : at
        const child = (frame.value as Record<string | number, unknown>)[key]

        path.push(key)

        const step = visit(child, path)

        if (step === 'stop') {
            return
        }

        if (step === 'skip' || !enter(child)) {
            path.pop()
        }
    }
}
