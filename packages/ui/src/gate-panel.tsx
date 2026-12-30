// SPDX-License-Identifier: Apache-2.0
// The places of a release, their gates and what can be pressed in each. They take data and callbacks; which
// places there are, and what their gates ask for, is decided by whoever renders them.

import type { ColorToken } from '@grantgate/config-model'
import type { ComponentProps, CSSProperties, ReactNode } from 'react'
import { ApprovalsIcon, GateIcon, LockIcon, SnowflakeIcon } from './icons/icons.tsx'
import { PlaceField, type PlaceFieldProps, PlaceName } from './place-field.tsx'

export interface GateProps {
    state: 'open' | 'approval' | 'locked' | 'frozen' | 'shut'
    /** What it asks for, in words: the glyph alone says nothing. */
    title: string
    /** The language of the title, where it is not the page's. */
    lang?: string | undefined
}

const GLYPHS = {
    open: <GateIcon state="open" />,
    approval: <ApprovalsIcon />,
    locked: <LockIcon />,
    frozen: <SnowflakeIcon />,
    shut: <GateIcon state="shut" />
}

function Said({ state, title, lang }: GateProps) {
    return (
        <>
            {GLYPHS[state]}
            <span className="sr" lang={lang}>
                {title}
            </span>
        </>
    )
}

/**
 * The places, in one element whatever the shape, so that a form open in one of them stays where it is when the
 * shape changes. `one` lies down; `fork` stacks the second step beside the first; `row` stands side by side;
 * `upright` stands its `stations` beside the one open place.
 */
export function Places({
    shape,
    columns,
    rows = 1,
    open,
    stations,
    children
}: {
    shape: 'one' | 'row' | 'fork' | 'upright'
    columns: number
    /** The most places in one step: a column of places is that many rows. */
    rows?: number
    /** The column with a form open in it, which takes the room: the others keep their name and how they stand. */
    open?: number
    stations?: ReactNode
    children: ReactNode
}) {
    const widths = Array.from({ length: columns }, (_, at) =>
        at + 1 === open ? 'minmax(0, 6fr)' : 'minmax(9.25rem, 1fr)'
    )
    const classes = [
        shape === 'upright' ? 'upright' : 'places',
        (shape === 'one' || shape === 'fork') && `places--${shape}`,
        open !== undefined && shape !== 'upright' && 'places--open'
    ]

    return (
        <div
            className={classes.filter(Boolean).join(' ')}
            style={
                {
                    '--places': columns,
                    '--rows': rows,
                    ...(open !== undefined && { '--open-columns': widths.join(' ') })
                } as CSSProperties
            }
        >
            {stations}
            {children}
        </div>
    )
}

export function PlaceBox({
    name,
    color,
    protected: guarded,
    shut,
    words,
    row,
    beside,
    forked,
    at,
    gate,
    here,
    children,
    className,
    style,
    ...rest
}: Omit<ComponentProps<'section'>, 'color'> &
    Pick<PlaceFieldProps, 'name' | 'color' | 'protected' | 'shut' | 'words'> & {
        /** Lies down: the field at the side, what can be pressed beside it. */
        row?: boolean
        /** Stands open beside the upright line. */
        beside?: boolean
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
        beside && 'place--beside',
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
            <PlaceField name={name} color={color} protected={guarded} shut={shut} words={words}>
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

export interface Station {
    id: string
    name: string
    color: ColorToken
    /** How this release stands there, in a word or two. */
    status: ReactNode
    mark?: ReactNode
    gate?: GateProps
    selected: boolean
}

export function Stations({
    label,
    stations,
    onChoose
}: {
    label: string
    stations: Station[]
    onChoose: (id: string) => void
}) {
    return (
        <ol className="stations" aria-label={label}>
            {stations.map(({ id, name, color, status, mark, gate, selected }) => (
                <li key={id} className={selected ? 'station is-on' : 'station'} data-place={color}>
                    <span className="station__mark">{mark ?? <span className="trail__dot" />}</span>
                    <button
                        type="button"
                        className="station__what"
                        title={name}
                        aria-current={selected || undefined}
                        onClick={() => onChoose(id)}
                    >
                        <span className="name">
                            <PlaceName name={name} />
                        </span>
                        <span className="small">{status}</span>
                    </button>
                    {gate && (
                        <span className="station__gate" title={gate.title}>
                            <Said {...gate} />
                        </span>
                    )}
                </li>
            ))}
        </ol>
    )
}
