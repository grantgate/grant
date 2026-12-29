// SPDX-License-Identifier: Apache-2.0
// A time, or a date and time, that keeps what is being typed: a year goes through 0002 on its way to 2027,
// and only a whole value is written.

import { type ComponentProps, useState } from 'react'

export function TimeBox({
    value,
    onWrite,
    ...rest
}: Omit<ComponentProps<'input'>, 'value' | 'onChange'> & {
    value: string
    onWrite: (value: string) => void
}) {
    const [typed, setTyped] = useState(value)
    const [from, setFrom] = useState(value)
    if (from !== value) {
        setFrom(value)
        setTyped(value)
    }

    return (
        <input
            {...rest}
            className="input"
            value={typed}
            onChange={(event) => {
                const next = event.target.value
                setTyped(next)
                // A date that starts with a zero is one half typed.
                if (next && (rest.type === 'time' || !next.startsWith('0'))) onWrite(next)
            }}
            onBlur={() => setTyped(value)}
        />
    )
}
