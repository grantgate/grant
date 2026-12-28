// SPDX-License-Identifier: Apache-2.0
// Any number of a few things, each a checkbox under one heading.
import { type ReactNode, useId } from 'react'
import { type Found, messageIds, Problems } from './problems.tsx'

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
    found = [],
    describedBy,
    disabled,
    children
}: {
    legend: string
    options: readonly Option[]
    chosen: readonly string[]
    /** What is chosen now, in the order of the options; what is not offered follows. */
    onChoose: (chosen: string[]) => void
    error?: string
    /** What a check has found of the choice as a whole. */
    found?: readonly Found[]
    /** Of what is said of the choice outside it. */
    describedBy?: string
    disabled?: boolean
    /** What goes under the boxes: notes, and what is wrong. */
    children?: ReactNode
}) {
    const id = useId()
    // One box for each id: a merge may leave two items of one.
    const once = [...new Map(options.map((option) => [option.id, option])).values()]
    // Chosen and no longer offered, as something since removed is: kept and shown until it is unticked.
    const offered = new Set(once.map((option) => option.id))
    const lost = [...new Set(chosen)]
        .filter((each) => !offered.has(each))
        .map((each): Option => {
            const name = `missing: ${each}`
            return { id: each, name, face: <span className="chip chip--off">{name}</span> }
        })
    const all = [...once, ...lost]
    const by = [describedBy, error && `${id}-error`, ...messageIds(`${id}-found`, found)]
        .filter(Boolean)
        .join(' ')

    return (
        <fieldset className="control" disabled={disabled} aria-describedby={by || undefined}>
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
            {found.length > 0 && <Problems id={`${id}-found`} found={found} />}
            {children}
        </fieldset>
    )
}
