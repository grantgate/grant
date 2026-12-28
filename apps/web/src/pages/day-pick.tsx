// SPDX-License-Identifier: Apache-2.0
// A day to narrow a list by, shared by the runs and audit lists. The day is the reader's own: its parts
// are read from the calendar, and it is applied only once it is a whole day there.

import { useState } from 'react'

/** The last day a date field takes: a longer year is none the API reads. */
export const LAST_DAY = '9999-12-31'

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/

/** The parts of a day written as `2026-12-01`, where the calendar has it. */
export function dayOf(value: string) {
    const [year, month, day] = DAY.exec(value)?.slice(1).map(Number) ?? []
    if (year === undefined || month === undefined || day === undefined) return undefined
    const at = new Date(year, month - 1, day)
    // A day that is not there, as 31 June or month 13, would be taken for another, and so would a year
    // under 100.
    const same = at.getFullYear() === year && at.getMonth() === month - 1 && at.getDate() === day

    return same ? { year, month, day } : undefined
}

type DayPickProps = {
    label: string
    value: string
    min?: string | undefined
    max?: string | undefined
    onPick: (day: string) => void
}

/**
 * A day to narrow by. What is typed is applied once it is a whole day, and on Enter or on leaving the field
 * it is applied or put back, so that the field never says other than the list.
 */
export function DayPick({ label, value, onPick, ...limits }: DayPickProps) {
    const [typed, setTyped] = useState(value)
    const [from, setFrom] = useState(value)
    // Kept while the field has the focus: it does not turn into another under the person's hands.
    const [kept, setKept] = useState<'date' | 'text'>()
    if (from !== value) {
        setFrom(value)
        setTyped(value)
    }
    // A day field would show nothing of what is not a day of the calendar.
    const type = kept ?? (value === '' || dayOf(value) ? 'date' : 'text')
    const leave = (field: HTMLInputElement) => {
        const written = field.value
        // A day field half filled in has no value, and is not the same as an empty one.
        const whole = written === '' ? !field.validity.badInput : !!dayOf(written)
        if (type === 'date' && !whole) {
            field.value = value
            setTyped(value)
        } else if (written !== value) {
            onPick(written)
        }
    }

    return (
        <label className="pick">
            <span className="text-ink-soft">{label}</span>
            <input
                type={type}
                value={typed}
                {...limits}
                onFocus={() => setKept(type)}
                onBlur={(event) => {
                    setKept(undefined)
                    leave(event.target)
                }}
                onKeyDown={(event) => event.key === 'Enter' && leave(event.currentTarget)}
                onChange={(event) => {
                    const day = event.target.value
                    setTyped(day)
                    // A year typed digit by digit passes through years that are none.
                    if (type === 'date' && (day === '' || (dayOf(day) && day >= '1000'))) onPick(day)
                }}
            />
        </label>
    )
}
