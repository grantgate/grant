// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from 'react'

export interface Step {
    key: string
    name: ReactNode
    detail?: ReactNode
    /** When it happened, and its own mark where the plain dot says too little: for a record. */
    time?: ReactNode
    mark?: ReactNode
    /** Where a run stands at this step; left out for what is only to come. */
    state?: 'done' | 'now' | 'next' | 'hold' | 'bad'
}

/** What a station's mark says, for who does not see it. */
export type TrailWords = Record<NonNullable<Step['state']>, string>

const SAID: TrailWords = {
    done: 'done',
    now: 'now',
    next: 'not reached',
    hold: 'waiting',
    bad: 'stopped here'
}

/** What is to come, how far a run has come (`across`), or with `timed` what has happened. */
type TrailProps = {
    label: string
    steps: Step[]
    across?: boolean
    timed?: boolean
    /** What a screen reader says for the marks, in the language of the page. */
    said?: TrailWords
}

/** A line with a station for each step. */
export function Trail({ label, steps, across, timed, said = SAID }: TrailProps) {
    const form = (across && ' trail--across') || (timed && ' trail--timed') || ''

    return (
        <ol className={`trail${form}`} aria-label={label}>
            {steps.map(({ key, name, detail, state, time, mark }) => (
                <li
                    key={key}
                    data-state={state}
                    aria-current={state === 'now' || state === 'hold' ? 'step' : undefined}
                >
                    {time && <span className="trail__time">{time}</span>}
                    {mark ? <span className="trail__mark">{mark}</span> : <span className="trail__dot" />}
                    <span className="trail__what">
                        <span className="name">
                            {name}
                            {state && <span className="sr">, {said[state]}</span>}
                        </span>
                        {detail && <span className="trail__detail">{detail}</span>}
                    </span>
                </li>
            ))}
        </ol>
    )
}
