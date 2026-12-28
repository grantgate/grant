// SPDX-License-Identifier: Apache-2.0
// A choice of one of a few on an action's page, each with what it means under it, and what holds where none is
// written.

import { type ReactNode, useId } from 'react'
import { useTranslation } from 'react-i18next'
import type { Located } from '../draft-issues.ts'
import { messageIds, Problems } from './problems.tsx'

/** What holds: a null that is written is no default, and is shown as what it is. */
export const holding = (value: unknown, byDefault: string) => (value === undefined ? byDefault : value)

/** A choice as it is written: left out where that says the same, unless the published action has it written. */
export const kept = (value: string, byDefault: string, before: unknown) =>
    value === byDefault && before === undefined ? undefined : value

/** One of a few, each with what it means under it. */
export function Ways({
    legend,
    name,
    help,
    options,
    chosen,
    otherwise,
    onChoose,
    found
}: {
    legend: string
    name: string
    help?: ReactNode
    options: ReadonlyArray<readonly [value: string, name: string, what: string]>
    chosen: unknown
    /** What to say of a choice that is none of the options; without it, what is written. */
    otherwise?: string
    onChoose: (value: string) => void
    found: readonly Located[]
}) {
    const { t } = useTranslation('build')
    const id = useId()

    return (
        <fieldset className="control" aria-describedby={messageIds(id, found).join(' ') || undefined}>
            <legend className="label">{legend}</legend>
            {help && <p className="help">{help}</p>}
            {options.map(([value, words, what]) => (
                <div key={value}>
                    <label className="check">
                        <input
                            type="radio"
                            name={`${id}-${name}`}
                            checked={chosen === value}
                            aria-describedby={`${id}-${value}`}
                            onChange={() => onChoose(value)}
                        />
                        {words}
                    </label>
                    <p className="help" id={`${id}-${value}`}>
                        {what}
                    </p>
                </div>
            ))}
            {!options.some(([value]) => value === chosen) && (
                <p className="help">
                    {otherwise ?? t('action.writtenAs', { value: JSON.stringify(chosen) })}
                </p>
            )}
            {found.length > 0 && <Problems id={id} found={found} />}
        </fieldset>
    )
}
