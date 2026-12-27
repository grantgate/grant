// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from 'react'

export interface Step {
    key: string
    name: ReactNode
    detail?: ReactNode
}

/** What is to come: a line with a hollow station for each step. */
export function Trail({ label, steps }: { label: string; steps: Step[] }) {
    return (
        <ol className="trail" aria-label={label}>
            {steps.map(({ key, name, detail }) => (
                <li key={key}>
                    <span className="trail__dot" />
                    <span className="trail__what">
                        <span className="name">{name}</span>
                        {detail && <span className="trail__detail">{detail}</span>}
                    </span>
                </li>
            ))}
        </ol>
    )
}
