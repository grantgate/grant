// SPDX-License-Identifier: Apache-2.0
// A box that keeps its text as typed while what it says is written into the document: a number's point, or
// a new line at the end, is not to vanish under the fingers.

import { useEffect, useState } from 'react'
import { Labelled } from './labelled.tsx'
import type { Found } from './problems.tsx'

/** A text as it is, a number, a whole one, or a list with one entry a line. */
export type BoxKind = 'text' | 'number' | 'whole' | 'lines'

const shown = (value: unknown) => {
    if (Array.isArray(value)) return value.join('\n')
    return value === undefined || value === null ? '' : String(value)
}

/** What `text` is written as: undefined for nothing, null where a number is half typed. */
function read(kind: BoxKind, text: string): unknown {
    if (kind === 'lines') {
        const entries = text.split('\n').filter((line) => line !== '')
        return entries.length ? entries : undefined
    }
    if (text === '') return undefined
    if (kind === 'text') return text
    const number = Number(text)
    if (kind === 'whole') return /^\s*-?\d+\s*$/.test(text) && Number.isSafeInteger(number) ? number : null

    return text.trim() !== '' && Number.isFinite(number) && !/[.eE+-]$/.test(text) ? number : null
}

export function TypedBox({
    label,
    kind,
    value,
    onWrite,
    help,
    found,
    rows
}: {
    label: string
    kind: BoxKind
    /** What the document holds. */
    value: unknown
    onWrite: (value: unknown) => void
    help?: string
    found?: readonly Found[]
    /** More than one line, where the text may have them. */
    rows?: number
}) {
    const held = shown(value)
    const [typed, setTyped] = useState(held)
    useEffect(() => {
        setTyped((now) => (shown(read(kind, now)) === held ? now : held))
    }, [kind, held])
    const write = (next: string) => {
        setTyped(next)
        const out = read(kind, next)
        if (out !== null) onWrite(out)
    }
    const such = kind === 'whole' ? 'a whole number, such as 20' : 'a number, such as 2 or 0.5'
    const problem = read(kind, typed) === null ? `Write ${such}, or leave it empty.` : undefined

    return (
        <Labelled label={label} help={help} error={problem} found={found}>
            {(tied) =>
                rows ? (
                    <textarea
                        {...tied}
                        className="input"
                        rows={rows}
                        value={typed}
                        onChange={(event) => write(event.target.value)}
                    />
                ) : (
                    <input
                        {...tied}
                        className="input"
                        inputMode={kind === 'whole' ? 'numeric' : kind === 'number' ? 'decimal' : undefined}
                        value={typed}
                        onChange={(event) => write(event.target.value)}
                    />
                )
            }
        </Labelled>
    )
}
