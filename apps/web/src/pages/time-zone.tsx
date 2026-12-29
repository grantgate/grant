// SPDX-License-Identifier: Apache-2.0
// An IANA time zone, typed or chosen from those this browser knows. Empty leaves it to the project.

import { useId } from 'react'
import { Labelled } from './labelled.tsx'
import type { Found } from './problems.tsx'

let zones: string[] | undefined
/** Read once: a list of hundreds. */
const known = () => {
    zones ??= Intl.supportedValuesOf('timeZone')
    return zones
}

export function TimeZone({
    label,
    help,
    value,
    found,
    onChange
}: {
    label: string
    help: string
    value: string | undefined
    found?: readonly Found[]
    onChange: (value: string | undefined) => void
}) {
    const list = useId()

    return (
        <Labelled label={label} help={help} found={found}>
            {(tied) => (
                <>
                    <input
                        {...tied}
                        className="input"
                        list={list}
                        spellCheck={false}
                        value={value ?? ''}
                        onChange={(event) => onChange(event.target.value || undefined)}
                    />
                    <datalist id={list}>
                        {known().map((zone) => (
                            <option key={zone} value={zone} />
                        ))}
                    </datalist>
                </>
            )}
        </Labelled>
    )
}
