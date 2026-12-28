// SPDX-License-Identifier: Apache-2.0
// A box of text that something else has checked: its label, its help and what is wrong with it. It knows
// nothing of who checked it. ExpressionField and TemplateField are made of it.

import type { ContextId } from '@grantgate/expression'
import { type ReactNode, useId, useRef } from 'react'
import { type Found, messageIds, Problems } from './problems.tsx'

export interface CheckedTextProps {
    label: ReactNode
    value: string
    onChange: (value: string) => void
    /** Of the text as it is: leave out the ranges of problems found in an earlier one. */
    problems?: readonly Found[]
    /** Where the text is read, and so which names it may use. */
    context: ContextId
    help?: ReactNode
    disabled?: boolean
}

/**
 * Selects a part of the box's text and brings it into view. Chromium does not scroll a textarea to a selection
 * set from code, so how far down it is gets measured in a copy of the box.
 */
function mark(box: HTMLTextAreaElement, start: number, end: number) {
    box.focus()
    box.setSelectionRange(start, end)

    const copy = box.cloneNode() as HTMLTextAreaElement

    copy.removeAttribute('id')
    // No taller than its text, and as narrow as the box is beside its scrollbar.
    Object.assign(copy.style, {
        height: '0',
        minHeight: '0',
        overflowY: box.scrollHeight > box.clientHeight ? 'scroll' : 'hidden'
    })
    copy.value = box.value.slice(0, start)
    box.after(copy)
    box.scrollTop = copy.scrollHeight - box.clientHeight / 2
    copy.remove()
}

/** Line breaks as spaces, one for one, in the box itself first so that the cursor stays where it is. */
function unbreak(box: HTMLTextAreaElement) {
    const { value, selectionStart, selectionEnd } = box
    if (!/[\r\n]/.test(value)) return

    box.value = value.replace(/[\r\n]/g, ' ')
    box.setSelectionRange(selectionStart, selectionEnd)
}

export function CheckedText({
    label,
    value,
    onChange,
    problems = [],
    context,
    help,
    disabled,
    oneLine,
    ...box
}: CheckedTextProps & {
    oneLine?: boolean
    rows: number
    className: string
    spellCheck?: boolean
    autoCapitalize?: string
    onFocus?: () => void
}) {
    const id = useId()
    const ref = useRef<HTMLTextAreaElement>(null)
    const described = [...(help ? [`${id}-help`] : []), ...messageIds(`${id}-problems`, problems)]
    /** An offset in the text as the box counts it: it holds `\r\n` as one character. */
    const inBox = (offset: number) => value.slice(0, offset).replaceAll('\r\n', '\n').length

    // A range past the end of the text would mark the wrong thing, and a disabled box takes no mark.
    const found = problems.map(({ range, ...problem }) =>
        range && !disabled && range.start <= range.end && range.end <= value.length
            ? { ...problem, range }
            : problem
    )

    return (
        <div className="control">
            <label className="label" htmlFor={id}>
                {label}
            </label>
            <textarea
                {...box}
                ref={ref}
                id={id}
                value={value}
                disabled={disabled}
                autoComplete="off"
                data-context={context}
                aria-invalid={problems.some(({ severity }) => severity === 'error') || undefined}
                aria-describedby={described.join(' ') || undefined}
                onChange={({ target }) => {
                    if (oneLine) unbreak(target)
                    onChange(target.value)
                }}
            />
            {help && (
                <p className="help" id={`${id}-help`}>
                    {help}
                </p>
            )}
            <Problems
                id={`${id}-problems`}
                found={found}
                onShow={({ start, end }) => {
                    if (ref.current) mark(ref.current, inBox(start), inBox(end))
                }}
            />
        </div>
    )
}
