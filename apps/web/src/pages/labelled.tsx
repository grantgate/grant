// SPDX-License-Identifier: Apache-2.0
// A control of any kind with its label, what helps and what is wrong, as `Field` has them for an input.
import { type ReactNode, useId } from 'react'

/** What ties the control to its label and messages. */
export interface Tied {
    id: string
    'aria-invalid'?: boolean
    'aria-describedby'?: string
}

export function Labelled({
    label,
    help,
    error,
    children
}: {
    label: string
    help?: string
    error?: string
    children: (tied: Tied) => ReactNode
}) {
    const id = useId()
    const by = [help && `${id}-help`, error && `${id}-error`].filter(Boolean).join(' ')

    return (
        <div className="control">
            <label className="label" htmlFor={id}>
                {label}
            </label>
            {children({ id, 'aria-invalid': error ? true : undefined, 'aria-describedby': by || undefined })}
            {help && (
                <p className="help" id={`${id}-help`}>
                    {help}
                </p>
            )}
            {error && (
                <p className="fault" id={`${id}-error`}>
                    {error}
                </p>
            )}
        </div>
    )
}
