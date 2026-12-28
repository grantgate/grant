// SPDX-License-Identifier: Apache-2.0
// The id of an item of a configuration, which others go by. It is written when the field is left, as what is
// half typed is no id to know anything by.

import { useEffect, useState } from 'react'
import { Labelled } from './labelled.tsx'
import type { Found } from './problems.tsx'

export function IdField({
    id,
    held,
    help,
    found,
    problemOf,
    write
}: {
    id: string
    /** Why it stays as it is, where it does. */
    held: string | undefined
    help: string
    /** What a check has found at the id the item has. */
    found: readonly Found[]
    problemOf: (typed: string) => string | undefined
    write: (typed: string) => void
}) {
    const [typed, setTyped] = useState(id)
    useEffect(() => setTyped(id), [id])
    // Something may come to name it while another is half typed: the field says what the item has.
    if (held && typed !== id) setTyped(id)
    const problem = typed === id ? undefined : problemOf(typed)
    const leave = () => {
        if (typed !== id && !problem && !held) write(typed)
    }

    return (
        <Labelled label="ID" help={held ?? help} error={problem} found={found}>
            {(tied) => (
                <input
                    {...tied}
                    className="input"
                    value={typed}
                    readOnly={held !== undefined}
                    spellCheck={false}
                    onChange={(event) => setTyped(event.target.value)}
                    onBlur={leave}
                    onKeyDown={(event) => event.key === 'Enter' && leave()}
                />
            )}
        </Labelled>
    )
}
