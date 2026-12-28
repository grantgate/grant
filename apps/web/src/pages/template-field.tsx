// SPDX-License-Identifier: Apache-2.0
// A box for a text with `{{ path }}` values in it, with the problems that whoever uses it has found in it, and
// the names it can be made of to put in where the cursor is.

import { interpolationAt } from '@grantgate/expression'
import { Button } from '@grantgate/ui'
import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { CheckedText, type CheckedTextProps } from './checked-text.tsx'
import { useFocusNext } from './order-buttons.tsx'

/** Names to choose from, by namespace. */
export type Names = ReadonlyArray<{ namespace: string; names: readonly string[] }>

/**
 * What is written for `name` where `from` to `to` is chosen, and in place of what: braces are not put inside
 * braces. An interpolation the choice is in gives way whole; one that was never closed gives way with what is
 * typed of its name, and is closed where more than a name stands in it.
 */
function placed(value: string, from: number, to: number, name: string) {
    const first = interpolationAt(value, from)
    const last = interpolationAt(value, to)
    const text = `{{ ${name} }}`

    if (first && first.end === undefined) {
        if (!/^\s*[\w.-]*\s*$/.test(value.slice(first.start + 2, from))) {
            const space = /\s$/.test(value.slice(0, from)) ? '' : ' '

            return { start: from, end: to, text: `${space}}}${text}` }
        }
        const rest = /^[\w.-]*/.exec(value.slice(to))?.[0] ?? ''

        return { start: first.start, end: to + rest.length, text }
    }

    return { start: first?.start ?? from, end: Math.max(to, first?.end ?? 0, last?.end ?? 0), text }
}

export function TemplateField({
    names = [],
    into,
    oneLine = false,
    ...props
}: CheckedTextProps & {
    names?: Names
    /** A text that is one line wherever it is shown: a line break put into it becomes a space. */
    oneLine?: boolean
    /** What the box is of, among others of its label. */
    into?: string
}) {
    const field = useRef<HTMLDivElement>(null)
    const menu = useRef<HTMLDetailsElement>(null)
    const focusNext = useFocusNext()
    const beenIn = useRef(false)
    const shut = () => {
        if (menu.current) menu.current.open = false
    }
    const put = (name: string) => {
        const box = field.current?.querySelector('textarea')
        if (!box) return
        const { value } = box
        // A box nobody has been in has its cursor at the start: a name is added at its end.
        const chosen = beenIn.current ? [box.selectionStart, box.selectionEnd] : [value.length, value.length]
        const { start, end, text } = placed(value, chosen[0] as number, chosen[1] as number, name)

        focusNext(() => {
            box.setSelectionRange(start + text.length, start + text.length)
            return box
        })
        shut()
        props.onChange(value.slice(0, start) + text + value.slice(end))
    }

    const { t } = useTranslation('build')

    return (
        <div ref={field}>
            <CheckedText
                {...props}
                // One row, and as many as a written text has lines, so that none of it is out of sight.
                rows={oneLine ? props.value.split(/\r\n|\r|\n/).length : 2}
                oneLine={oneLine}
                className="input"
                onFocus={() => {
                    beenIn.current = true
                }}
            />
            {names.length > 0 && (
                <details
                    ref={menu}
                    className="names"
                    onKeyDown={(event) => {
                        if (event.key !== 'Escape' || !menu.current?.open) return
                        shut()
                        menu.current.querySelector('summary')?.focus()
                    }}
                >
                    <summary aria-label={into && t('mapping.insertInto', { into })}>
                        {t('mapping.insertValue')}
                    </summary>
                    <div className="names__list">
                        {names.map((group) => (
                            <fieldset key={group.namespace}>
                                <legend className="help">{group.namespace}</legend>
                                {group.names.map((name) => (
                                    <Button
                                        key={name}
                                        type="button"
                                        variant="quiet"
                                        size="s"
                                        className="input--code"
                                        onClick={() => put(name)}
                                    >
                                        {name}
                                    </Button>
                                ))}
                            </fieldset>
                        ))}
                    </div>
                </details>
            )}
        </div>
    )
}
