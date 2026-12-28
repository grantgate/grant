// SPDX-License-Identifier: Apache-2.0
// A setting that is names to texts, such as headers, a row for each. A row is written once it has a name of
// its own: until then it is kept here and nowhere else.

import { Button } from '@grantgate/ui'
import { useEffect, useRef, useState } from 'react'
import { same } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import { Labelled } from './labelled.tsx'
import { useFocusNext } from './order-buttons.tsx'
import { Problems } from './problems.tsx'

interface Row {
    id: number
    name: string
    text: string
}
type Texts = Record<string, string>

/** The rows that are written: those with a name, and of one name the first. */
function kept(rows: readonly Row[]) {
    const taken = new Set<string>()

    return rows.filter((row) => row.name !== '' && !taken.has(row.name) && taken.add(row.name))
}
const textsOf = (rows: readonly Row[]): Texts =>
    Object.fromEntries(kept(rows).map((row) => [row.name, row.text]))

export function MapSetting({
    label,
    help,
    value,
    found,
    onWrite
}: {
    label: string
    help: string
    value: Texts
    found: readonly Located[]
    /** Writes the names and texts; an empty object where there are none left. */
    onWrite: (value: Texts, kind: 'typing' | 'choice') => void
}) {
    const last = useRef(0)
    const rowsOf = (texts: Texts) =>
        Object.entries(texts).map(([name, text]): Row => ({ id: ++last.current, name, text }))
    const [rows, setRows] = useState<Row[]>(() => rowsOf(value))
    const list = useRef<HTMLUListElement>(null)
    const add = useRef<HTMLDivElement>(null)
    const focusNext = useFocusNext()

    // Changed from elsewhere, such as by someone else: what is written is read from it again, a row keeping
    // its place in the keyboard's way, and those not written yet stay after it.
    const held = JSON.stringify(value)
    // biome-ignore lint/correctness/useExhaustiveDependencies: `held` is `value` as what it says
    useEffect(() => {
        setRows((now) => {
            if (same(textsOf(now), value)) return now
            const was = kept(now)
            const read = Object.entries(value).map(([name, text]): Row => {
                const id = was.find((row) => row.name === name)?.id ?? ++last.current
                return { id, name, text }
            })

            return [...read, ...now.filter((row) => !was.includes(row))]
        })
    }, [held])

    const written = kept(rows)
    const problemOf = (row: Row) => {
        if (written.includes(row)) return undefined
        if (row.name !== '') return 'Another row has this name, so this one is not kept.'

        return row.text === '' ? undefined : 'Name it, or it is not kept.'
    }
    const write = (next: Row[], kind: 'typing' | 'choice') => {
        setRows(next)
        if (!same(textsOf(next), value)) onWrite(textsOf(next), kind)
    }
    const append = () => {
        focusNext(() => list.current?.querySelector<HTMLInputElement>('li:last-child input'))
        setRows([...rows, { id: ++last.current, name: '', text: '' }])
    }
    const remove = (place: number) => {
        focusNext(() => {
            const left = [...(list.current?.querySelectorAll<HTMLElement>('[data-remove]') ?? [])]
            return left[Math.min(place, left.length - 1)] ?? add.current?.querySelector('button')
        })
        write(
            rows.filter((_, at) => at !== place),
            'choice'
        )
    }

    return (
        <fieldset className="control">
            <legend className="label">{label}</legend>
            <p className="help">{help}</p>
            <ul className="optionrows" ref={list}>
                {rows.map((row, place) => (
                    <li key={row.id} className="optionrow">
                        {(['name', 'text'] as const).map((part) => (
                            <Labelled
                                key={part}
                                label={part === 'name' ? 'Name' : 'Value'}
                                error={part === 'name' ? problemOf(row) : undefined}
                            >
                                {(tied) => (
                                    <input
                                        {...tied}
                                        className="input input--code"
                                        value={row[part]}
                                        spellCheck={false}
                                        onChange={(event) => {
                                            const typed = { ...row, [part]: event.target.value }
                                            write(
                                                rows.map((each) => (each.id === row.id ? typed : each)),
                                                'typing'
                                            )
                                        }}
                                    />
                                )}
                            </Labelled>
                        ))}
                        <Button
                            variant="quiet"
                            size="s"
                            className="edits"
                            data-remove
                            aria-label={`Remove ${row.name || 'the row without a name'} from ${label}`}
                            onClick={() => remove(place)}
                        >
                            Remove
                        </Button>
                    </li>
                ))}
            </ul>
            <div ref={add} className="edits">
                <Button size="s" aria-label={`Add to ${label}`} onClick={append}>
                    Add
                </Button>
            </div>
            {found.length > 0 && <Problems found={found} />}
        </fieldset>
    )
}
