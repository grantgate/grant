// SPDX-License-Identifier: Apache-2.0
// Any number of a few things, each a checkbox under one heading.
import { type ReactNode, useId } from 'react'

interface Option {
    id: string
    name: string
    /** What is shown in place of the name, such as a place's flag. */
    face?: ReactNode
}

export function Choices({
    legend,
    options,
    chosen,
    onChoose,
    error,
    disabled,
    children
}: {
    legend: string
    options: readonly Option[]
    chosen: readonly string[]
    /** What is chosen now, in the order of the options; what is not offered follows. */
    onChoose: (chosen: string[]) => void
    error?: string
    disabled?: boolean
    /** What goes under the boxes: notes, and what is wrong. */
    children?: ReactNode
}) {
    const id = useId()
    // Chosen and no longer offered, as something since removed is: kept and shown until it is unticked.
    const offered = new Set(options.map((option) => option.id))
    const lost = [...new Set(chosen)]
        .filter((each) => !offered.has(each))
        .map((each): Option => {
            const name = `missing: ${each}`
            return { id: each, name, face: <span className="chip chip--off">{name}</span> }
        })
    const all = [...options, ...lost]

    return (
        <fieldset
            className="control"
            disabled={disabled}
            aria-describedby={error ? `${id}-error` : undefined}
        >
            <legend className="label">{legend}</legend>
            <div className="choices">
                {all.map((option) => (
                    <label key={option.id} className="check">
                        <input
                            type="checkbox"
                            checked={chosen.includes(option.id)}
                            onChange={(event) =>
                                onChoose(
                                    all
                                        .map((each) => each.id)
                                        .filter((each) =>
                                            each === option.id ? event.target.checked : chosen.includes(each)
                                        )
                                )
                            }
                        />
                        {option.face ?? option.name}
                    </label>
                ))}
            </div>
            {error && (
                <p className="fault" id={`${id}-error`}>
                    {error}
                </p>
            )}
            {children}
        </fieldset>
    )
}
