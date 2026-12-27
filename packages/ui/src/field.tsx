// SPDX-License-Identifier: Apache-2.0
import { type ComponentProps, type ReactNode, useId } from 'react'
import { ErrorIcon } from './icons/icons.tsx'

export interface FieldProps extends ComponentProps<'input'> {
    label: ReactNode
    hint?: ReactNode
    /** What is wrong with the value and how to mend it. */
    error?: ReactNode
}

/** A text field: its label, its hint and its error, all tied to the input. */
export function Field({
    label,
    hint,
    error,
    id,
    className,
    'aria-describedby': described,
    ...rest
}: FieldProps) {
    const own = useId()
    const input = id ?? own
    const by = [hint && `${input}-hint`, error && `${input}-error`, described].filter(Boolean).join(' ')

    return (
        <div className="control">
            <label className="label" htmlFor={input}>
                {label}
            </label>
            <input
                {...rest}
                className={className ? `input ${className}` : 'input'}
                id={input}
                aria-invalid={error ? true : rest['aria-invalid']}
                aria-describedby={by || undefined}
            />
            {hint && (
                <p className="help" id={`${input}-hint`}>
                    {hint}
                </p>
            )}
            {error && (
                <p className="fault" id={`${input}-error`}>
                    <ErrorIcon />
                    <span>{error}</span>
                </p>
            )}
        </div>
    )
}
