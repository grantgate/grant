// SPDX-License-Identifier: Apache-2.0
// A control of any kind with its label, what helps and what is wrong, as `Field` has them for an input.
import { type ReactNode, useId } from 'react'
import { type Found, messageIds, Problems } from './problems.tsx'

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
    found = [],
    children
}: {
    label: string
    help?: string
    error?: ReactNode
    /** What a check has found at this control. */
    found?: readonly Found[]
    children: (tied: Tied) => ReactNode
}) {
    const id = useId()
    const by = [help && `${id}-help`, error && `${id}-error`, ...messageIds(`${id}-found`, found)]
        .filter(Boolean)
        .join(' ')
    const wrong = Boolean(error) || found.some(({ severity }) => severity === 'error')

    return (
        <div className="control">
            <label className="label" htmlFor={id}>
                {label}
            </label>
            {children({ id, 'aria-invalid': wrong || undefined, 'aria-describedby': by || undefined })}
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
            {found.length > 0 && <Problems id={`${id}-found`} found={found} />}
        </div>
    )
}
