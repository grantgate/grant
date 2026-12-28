// SPDX-License-Identifier: Apache-2.0
// The rows of something that is written as names and their values, such as headers or what an action sends.
// A row is written once it has a name of its own: until then it is kept here and nowhere else.

import { useEffect, useRef, useState } from 'react'
import { same } from '../draft-document.ts'

export interface Row {
    id: number
    name: string
    /** Undefined: nothing that can be written yet. */
    value: unknown
    /** Not written when the whole was changed from elsewhere: it waits to be changed here. */
    held?: boolean
}
type Named = Record<string, unknown>

/** The rows that are written: those with a name and a value, and of one name the first. */
function kept(rows: readonly Row[]) {
    const taken = new Set<string>()

    return rows.filter(({ name, value, held }) => {
        if (name === '' || value === undefined || held || taken.has(name)) return false
        taken.add(name)
        return true
    })
}
const namedOf = (rows: readonly Row[]): Named =>
    Object.fromEntries(kept(rows).map((row) => [row.name, row.value]))

export function useRows(value: Named, onWrite: (value: Named, kind: 'typing' | 'choice') => void) {
    const last = useRef(0)
    const [rows, setRows] = useState<Row[]>(() =>
        Object.entries(value).map(([name, each]) => ({ id: ++last.current, name, value: each }))
    )

    // Changed from elsewhere, such as by someone else: what is written is read from it again, a row keeping
    // its place in the keyboard's way, and those not written yet stay after it.
    const held = JSON.stringify(value)
    // biome-ignore lint/correctness/useExhaustiveDependencies: `held` is `value` as what it says
    useEffect(() => {
        setRows((now) => {
            if (same(namedOf(now), value)) return now
            const was = kept(now)
            const read = Object.entries(value).map(([name, each]): Row => {
                const id = was.find((row) => row.name === name)?.id ?? ++last.current
                return { id, name, value: each }
            })

            // A second row of a name would be its first once that one is gone, and look written though it is
            // not: it is held back.
            const waiting = now.filter((row) => !was.includes(row))

            return [...read, ...waiting.map((row) => (row.name === '' ? row : { ...row, held: true }))]
        })
    }, [held])

    const written = kept(rows)
    const write = (next: Row[], kind: 'typing' | 'choice') => {
        setRows(next)
        if (!same(namedOf(next), value)) onWrite(namedOf(next), kind)
    }

    return {
        rows,
        isWritten: (row: Row) => written.includes(row),
        /** Why a row is not written, where that is to be said. */
        problemOf(row: Row) {
            if (written.includes(row)) return undefined
            if (row.name === '') return row.value === '' ? undefined : 'Name it, or it is not kept.'

            if (row.value === undefined) return 'It has no value, so it is not kept.'

            return written.some((other) => other.name === row.name)
                ? 'Another row has this name, so this one is not kept.'
                : 'It is not in the draft: change it here to write it.'
        },
        change(row: Row, over: Partial<Row>, kind: 'typing' | 'choice' = 'typing') {
            const changed = { ...row, ...over, held: false }
            write(
                rows.map((each) => (each.id === row.id ? changed : each)),
                kind
            )
        },
        remove(row: Row) {
            write(
                rows.filter((each) => each.id !== row.id),
                'choice'
            )
        },
        /** A row more, written at once where it comes with a name. */
        add(name = '') {
            const next = [...rows, { id: ++last.current, name, value: '' }]
            // Without one there is nothing to write, and nothing else is to be written for it.
            if (name === '') setRows(next)
            else write(next, 'choice')
        }
    }
}
