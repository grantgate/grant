// SPDX-License-Identifier: Apache-2.0
// Icons are decoration: whatever one says is also said in words beside it. The outlines of the shield, the
// snowflake and the three notice icons are from Lucide (ISC, LICENSE-lucide.txt); the gates and the stamp
// glyphs are Grant's own.

import type { ReactNode } from 'react'

function Icon({ children, gate }: { children: ReactNode; gate?: boolean }) {
    return (
        <svg className={gate ? 'i i--gate' : 'i'} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            {children}
        </svg>
    )
}

export const ShieldIcon = () => (
    <Icon>
        <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
        <path d="m9 12 2 2 4-4" />
    </Icon>
)

export const SnowflakeIcon = () => (
    <Icon>
        <path d="m10 20-1.25-2.5L6 18M10 4 8.75 6.5 6 6m8 14 1.25-2.5L18 18M14 4l1.25 2.5L18 6" />
        <path d="m17 21-3-6h-4m7-12-3 6 1.5 3M2 12h6.5L10 9m10 1-1.5 2 1.5 2" />
        <path d="M22 12h-6.5L14 15M4 10l1.5 2L4 14m3 7 3-6-1.5-3M7 3l3 6h4" />
    </Icon>
)

export const ErrorIcon = () => (
    <Icon>
        <circle cx="12" cy="12" r="10" />
        <path d="M12 8v4m0 4h.01" />
    </Icon>
)

export const WarnIcon = () => (
    <Icon>
        <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3M12 9v4m0 4h.01" />
    </Icon>
)

export const InfoIcon = () => (
    <Icon>
        <circle cx="12" cy="12" r="10" />
        <path d="M12 16v-4m0-4h.01" />
    </Icon>
)

const GATES = {
    open: ['M0 12h24', 'M8 2v5M8 17v5M16 2v5M16 17v5'],
    half: ['M0 12h14M20 12h4', 'M8 2v5M8 17v5M16 2v20'],
    shut: ['M0 12h6M18 12h6', 'M8 2v20M16 2v20']
}

/** The gate before a place: open, waiting for one more thing, or shut. */
export function GateIcon({ state }: { state: keyof typeof GATES }) {
    const [rail, posts] = GATES[state]

    return (
        <Icon gate>
            <path d={rail} strokeWidth="2" />
            <path d={posts} strokeWidth="2.5" />
        </Icon>
    )
}

/** The glyphs cut out of the square stamp of a state, on a grid of 16. */
export const STAMP_GLYPHS = {
    pass: 'M4 8.4l2.7 2.6L12 5.4',
    fail: 'M4.8 4.8l6.4 6.4M11.2 4.8l-6.4 6.4',
    move: 'M3.5 8h8M8.4 4.8L11.6 8l-3.2 3.2',
    wait: 'M5.5 3.8v8.4M10.5 3.8v8.4',
    queue: 'M8 4.4V8l2.4 1.8',
    stop: 'M4.5 8h7',
    block: 'M5 7.4h6v4.2H5zM6.3 7.2V5.9a1.7 1.7 0 0 1 3.4 0v1.3',
    build: 'M4 11.5h8M4 8h5M4 4.5h2.5'
}
