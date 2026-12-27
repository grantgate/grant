// SPDX-License-Identifier: Apache-2.0
// The value an input starts with (03 §8.3): written as it is, or worked out with an expression.

import { Button, ErrorIcon } from '@grantgate/ui'
import { useEffect, useState } from 'react'
import { emptied } from '../action-facts.ts'
import { member } from '../draft-document.ts'
import type { Located } from '../draft-issues.ts'
import { ExpressionField } from './expression-field.tsx'
import { Labelled } from './labelled.tsx'
import { Problems } from './problems.tsx'

interface DefaultForm {
    input: Record<string, unknown>
    /** The published input of the same key. */
    live: Record<string, unknown> | undefined
    /** What is wrong with the default. */
    found: readonly Located[]
    /** Writes a field of the input. */
    put: (field: string, value: unknown, kind?: 'typing' | 'choice') => void
}

export function InputDefault({ input, live, found, put }: DefaultForm) {
    if (input.type !== 'secret') return <DefaultField input={input} live={live} found={found} put={put} />
    if (input.default === undefined || input.default === null) return null

    return (
        <div>
            {/* What it holds is not shown: it may be the secret itself. */}
            {found.length > 0 ? (
                <Problems found={found} />
            ) : (
                <p className="fault">
                    <ErrorIcon />
                    <span>A secret takes no default: every member could read it.</span>
                </p>
            )}
            <Button size="s" onClick={() => put('default', undefined, 'choice')}>
                Remove the default
            </Button>
        </div>
    )
}

/** The value a field starts with: one written as it is, or worked out with an expression when it is asked. */
function DefaultField({ input, live, found, put }: DefaultForm) {
    const written = input.default
    const expression = member(written, 'expr')
    const text = typeof expression === 'string' ? expression : undefined
    const literal = text === undefined && written !== undefined && written !== null && written !== ''
    // Which box it is. Only the tick changes it, or a value from elsewhere that is of the other kind: an
    // expression cleared leaves nothing written, and the box stays the expression's.
    const [worked, setWorked] = useState(text !== undefined)
    useEffect(() => {
        if (text !== undefined) setWorked(true)
        else if (literal) setWorked(false)
    }, [text, literal])

    return (
        <>
            {worked ? (
                <ExpressionField
                    label="Default"
                    context="input.default"
                    value={text ?? ''}
                    problems={found}
                    onChange={(value) => put('default', value ? { expr: value } : emptied(live, 'default'))}
                />
            ) : (
                <WrittenDefault input={input} live={live} found={found} put={put} />
            )}
            <label className="check">
                <input
                    type="checkbox"
                    checked={worked}
                    onChange={(event) => {
                        setWorked(event.target.checked)
                        if (text !== undefined || literal) {
                            put('default', emptied(live, 'default'), 'choice')
                        }
                    }}
                />
                Work out the default with an expression
            </label>
        </>
    )
}

/** As a box holds a default: a list one entry a line. */
const shown = (value: unknown) => {
    if (Array.isArray(value)) return value.join('\n')
    return value === undefined || value === null ? '' : String(value)
}

/** What the box's text is written as for this type, or undefined for nothing; null where it is half typed. */
function read(type: unknown, text: string): unknown {
    if (type === 'multiselect') {
        const entries = text.split('\n').filter((line) => line !== '')
        return entries.length ? entries : undefined
    }
    if (text === '') return undefined
    if (type !== 'number') return text
    const number = Number(text)

    return text.trim() !== '' && Number.isFinite(number) && !/[.eE+-]$/.test(text) ? number : null
}

function WrittenDefault({ input, live, found, put }: DefaultForm) {
    const type = input.type
    const value = shown(input.default)
    // What is typed is kept as typed: a new line, or a number's point, is not to vanish under the fingers.
    const [typed, setTyped] = useState(value)
    useEffect(() => {
        setTyped((now) => (shown(read(type, now)) === value ? now : value))
    }, [type, value])
    const write = (next: string) => {
        setTyped(next)
        const out = read(type, next)
        if (out !== null) put('default', out === undefined ? emptied(live, 'default') : out)
    }
    const problem =
        read(type, typed) === null ? 'Write a number, such as 2 or 0.5, or leave it empty.' : undefined

    if (type === 'boolean') {
        return (
            <Labelled label="Default" found={found}>
                {(tied) => (
                    <select
                        {...tied}
                        className="input"
                        value={value}
                        onChange={(event) => {
                            const chosen = event.target.value
                            const next = chosen === '' ? emptied(live, 'default') : chosen === 'true'
                            put('default', next, 'choice')
                        }}
                    >
                        <option value="">None</option>
                        <option value="true">Yes</option>
                        <option value="false">No</option>
                    </select>
                )}
            </Labelled>
        )
    }

    return (
        <Labelled
            label="Default"
            help={type === 'multiselect' ? 'One value a line.' : undefined}
            error={problem}
            found={found}
        >
            {(tied) =>
                type === 'textarea' || type === 'multiselect' ? (
                    <textarea
                        {...tied}
                        className="input"
                        rows={3}
                        value={typed}
                        onChange={(event) => write(event.target.value)}
                    />
                ) : (
                    <input
                        {...tied}
                        className="input"
                        inputMode={type === 'number' ? 'decimal' : undefined}
                        value={typed}
                        onChange={(event) => write(event.target.value)}
                    />
                )
            }
        </Labelled>
    )
}
