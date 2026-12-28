// SPDX-License-Identifier: Apache-2.0
// A box that keeps its text as typed while what it says is written into the document: a number's point, or
// a new line at the end, is not to vanish under the fingers.

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { same } from '../draft-document.ts'
import { Labelled } from './labelled.tsx'
import type { Found } from './problems.tsx'

/** A text as it is, a number, a whole one, a list with one entry a line, or any value as JSON. */
export type BoxKind = 'text' | 'number' | 'whole' | 'lines' | 'json'

/** What a half typed number or JSON reads as: nothing to write. */
const HALF = Symbol('half typed')

/** A number that would be stored as another one, or as none: too large, or a whole one past what is exact. */
const lost = (value: unknown): boolean => {
    if (typeof value === 'number') {
        return !Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))
    }

    return typeof value === 'object' && value !== null && Object.values(value).some(lost)
}

/** What `text` says as JSON, or why it is not written. */
export function readJson(text: string): { value: unknown } | { fault: 'json' | 'jsonLarge' } {
    let value: unknown
    try {
        value = JSON.parse(text)
    } catch {
        return { fault: 'json' }
    }

    return lost(value) ? { fault: 'jsonLarge' } : { value }
}

/** Whether printing what `text` says gives it back, its spacing aside: as JSON, nothing of it is changed. */
export const printsBack = (text: string, value: unknown) =>
    text.replace(/("(?:\\.|[^"\\])*")|\s+/g, (_, quoted?: string) => quoted ?? '') === JSON.stringify(value)

const shown = (kind: BoxKind, value: unknown) => {
    if (kind === 'json') return value === undefined ? '' : JSON.stringify(value, null, 2)
    if (Array.isArray(value)) return value.join('\n')
    return value === undefined || value === null ? '' : String(value)
}

/** What `text` is written as: undefined for nothing. */
function read(kind: BoxKind, text: string): unknown {
    if (kind === 'lines') {
        const entries = text.split('\n').filter((line) => line !== '')
        return entries.length ? entries : undefined
    }
    if (text === '') return undefined
    if (kind === 'text') return text
    if (kind === 'json') {
        const said = readJson(text)
        return 'value' in said ? said.value : HALF
    }
    const number = Number(text)
    if (kind === 'whole') return /^\s*-?\d+\s*$/.test(text) && Number.isSafeInteger(number) ? number : HALF

    return text.trim() !== '' && Number.isFinite(number) && !/[.eE+-]$/.test(text) ? number : HALF
}

/** Whether `text` says `value`: JSON says the same however it is spaced and its keys are ordered. */
function says(kind: BoxKind, text: string, value: unknown) {
    const out = read(kind, text)
    if (out === HALF) return false

    return kind === 'json' ? same(out, value) : shown(kind, out) === shown(kind, value)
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
    const { t } = useTranslation('build')
    const held = shown(kind, value)
    const [typed, setTyped] = useState(held)
    // biome-ignore lint/correctness/useExhaustiveDependencies: `held` is `value` as it is shown
    useEffect(() => {
        setTyped((now) => (says(kind, now, value) ? now : held))
    }, [kind, held])
    const write = (next: string) => {
        setTyped(next)
        const out = read(kind, next)
        if (out !== HALF) onWrite(out)
    }
    let problem: string | undefined
    if (read(kind, typed) === HALF) {
        const said = kind === 'json' ? readJson(typed) : undefined
        problem =
            said && 'fault' in said
                ? t(said.fault === 'json' ? 'mapping.jsonFault' : 'mapping.jsonLarge')
                : t(kind === 'whole' ? 'mapping.wholeFault' : 'mapping.numberFault')
    }

    return (
        <Labelled label={label} help={help} error={problem} found={found}>
            {(tied) =>
                rows ? (
                    <textarea
                        {...tied}
                        className={kind === 'json' ? 'input input--code' : 'input'}
                        // JSON is as tall as it is long, up to a screenful.
                        rows={kind === 'json' ? Math.min(12, Math.max(rows, typed.split('\n').length)) : rows}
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
