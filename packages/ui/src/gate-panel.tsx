// SPDX-License-Identifier: Apache-2.0
// The places of a release, their gates and what can be pressed in each. They take data and callbacks; which
// places there are, and what their gates ask for, is decided by whoever renders them.

import type { ComponentProps, CSSProperties, ReactNode } from 'react'
import { ApprovalsIcon, GateIcon, LockIcon, SnowflakeIcon } from './icons/icons.tsx'
import { PlaceField, type PlaceFieldProps } from './place-field.tsx'

export interface GateProps {
    state: 'open' | 'approval' | 'locked' | 'frozen' | 'shut'
    /** What it asks for, in words: the glyph alone says nothing. */
    title: string
}

const GLYPHS = {
    open: <GateIcon state="open" />,
    approval: <ApprovalsIcon />,
    locked: <LockIcon />,
    frozen: <SnowflakeIcon />,
    shut: <GateIcon state="shut" />
}

function Said({ state, title }: GateProps) {
    return (
        <>
            {GLYPHS[state]}
            <span className="sr">{title}</span>
        </>
    )
}

/**
 * The places, in one element whatever the shape, so that a form open in one of them stays where it is when the
 * shape changes. `one` lies down; `fork` stacks the second step beside the first; `row` stands side by side.
 */
export function Places({
    shape,
    columns,
    rows = 1,
    children
}: {
    shape: 'one' | 'row' | 'fork'
    columns: number
    /** The most places in one step: a column of places is that many rows. */
    rows?: number
    children: ReactNode
}) {
    return (
        <div
            className={shape === 'row' ? 'places' : `places places--${shape}`}
            style={{ '--places': columns, '--rows': rows } as CSSProperties}
        >
            {children}
        </div>
    )
}

export function PlaceBox({
    name,
    color,
    protected: guarded,
    shut,
    row,
    forked,
    at,
    gate,
    here,
    children,
    className,
    style,
    ...rest
}: Omit<ComponentProps<'section'>, 'color'> &
    Pick<PlaceFieldProps, 'name' | 'color' | 'protected' | 'shut'> & {
        /** Lies down: the field at the side, what can be pressed beside it. */
        row?: boolean
        /** One of several places of one step, stacked behind one rail. */
        forked?: boolean
        /** Where it stands among steps: a column, and a row of it that runs to the next or to the end. */
        at?: { column: number; row: number; last: boolean }
        gate?: GateProps
        here?: ReactNode
    }) {
    const classes = [
        'place',
        row && 'place--row',
        forked && 'place--forked',
        at && 'place--placed',
        at && at.column > 1 && 'place--right',
        at && at.row > 1 && 'place--under',
        className
    ]

    return (
        <section
            {...rest}
            className={classes.filter(Boolean).join(' ')}
            data-place={color ?? undefined}
            aria-label={name}
            style={
                at
                    ? ({
                          '--column': at.column,
                          '--row': at.last ? `${at.row} / -1` : at.row,
                          ...style
                      } as CSSProperties)
                    : style
            }
        >
            <PlaceField name={name} color={color} protected={guarded} shut={shut}>
                {here}
            </PlaceField>
            <div className="place__body">{children}</div>
            {gate && (
                <span className="place__gate" title={gate.title}>
                    <Said {...gate} />
                </span>
            )}
        </section>
    )
}

export interface Reason {
    key: string
    id?: string
    icon: ReactNode
    tone?: 'care' | 'ink'
    content: ReactNode
}

/** One button and, in a line under it, what is to be known before it is pressed. */
export function Offer({ reasons, children, ...rest }: ComponentProps<'li'> & { reasons: Reason[] }) {
    return (
        <li {...rest} className="offer">
            {children}
            {reasons.length > 0 && (
                <ul className="offer__why">
                    {reasons.map(({ key, id, icon, tone, content }) => (
                        <li key={key} id={id} className={tone && `is-${tone}`}>
                            {icon}
                            <div>{content}</div>
                        </li>
                    ))}
                </ul>
            )}
        </li>
    )
}
