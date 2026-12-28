// SPDX-License-Identifier: Apache-2.0
import type { ReleaseStatus, RunStatus } from '@grantgate/config-model'
import type { ReactNode } from 'react'
import { STAMP_GLYPHS } from './icons/icons.tsx'

/** Colour, glyph and word of a state. It is never told by colour alone. */
type Mark = [
    tone: 'pass' | 'fail' | 'move' | 'wait' | 'quiet',
    glyph: keyof typeof STAMP_GLYPHS,
    word: string
]

const RUN: Record<RunStatus, Mark> = {
    created: ['quiet', 'queue', 'Created'],
    awaiting_approval: ['wait', 'wait', 'Awaiting approval'],
    blocked: ['wait', 'block', 'Blocked'],
    rejected: ['fail', 'fail', 'Rejected'],
    expired: ['quiet', 'stop', 'Expired'],
    queued: ['quiet', 'queue', 'Queued'],
    cancelled: ['quiet', 'stop', 'Cancelled'],
    dispatch_failed: ['fail', 'fail', 'Dispatch failed'],
    running: ['move', 'move', 'Running'],
    succeeded: ['pass', 'pass', 'Succeeded'],
    failed: ['fail', 'fail', 'Failed'],
    timed_out: ['quiet', 'queue', 'Timed out']
}

const RELEASE: Record<ReleaseStatus, Mark> = {
    building: ['quiet', 'build', 'Building'],
    ready: ['pass', 'pass', 'Ready'],
    failed: ['fail', 'fail', 'Build failed'],
    superseded: ['quiet', 'stop', 'Superseded'],
    withdrawn: ['quiet', 'stop', 'Withdrawn']
}

/** The word of a run's state, for where it stands without its stamp. */
export const runStatusWord = (status: RunStatus) => RUN[status]?.[2] ?? status

export type StatusStampProps = ({ run: RunStatus } | { release: ReleaseStatus }) & {
    /** Hides the word from sight, not from screen readers: only where the row already says it. */
    bare?: boolean
    /** The word in the page's language; the status's own English word when not given. */
    word?: ReactNode
}

export interface StampProps {
    tone: Mark[0]
    glyph: Mark[1]
    children: ReactNode
    /** Hides the word from sight, not from screen readers: only where the row already says it. */
    bare?: boolean
}

/** A square stamp and a word, for a state that is neither a run's nor a release's. */
export function Stamp({ tone, glyph, children, bare }: StampProps) {
    return (
        <span className={`stamp stamp--${tone}${bare ? ' stamp--bare' : ''}`}>
            <svg className="stamp__mark" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path d={STAMP_GLYPHS[glyph]} />
            </svg>
            {bare ? <span className="sr">{children}</span> : children}
        </span>
    )
}

export function StatusStamp(props: StatusStampProps) {
    // A state this page has not heard of, as a newer server may send, is shown by its own word.
    const [tone, glyph, word]: Mark = ('run' in props ? RUN[props.run] : RELEASE[props.release]) ?? [
        'quiet',
        'queue',
        'run' in props ? props.run : props.release
    ]

    return (
        <Stamp tone={tone} glyph={glyph} bare={props.bare}>
            {props.word ?? word}
        </Stamp>
    )
}
