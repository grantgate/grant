// SPDX-License-Identifier: Apache-2.0
import type { ColorToken } from '@grantgate/config-model'
import type { ReactNode } from 'react'
import { ShieldIcon } from './icons/icons.tsx'

/** The longest name shown whole. A longer one loses its middle, as the end often tells two places apart. */
const WHOLE = 72

/** A very long name with its middle cut, never inside a letter and its marks. */
function middleCut(name: string) {
    const letters = [...new Intl.Segmenter().segment(name)].map((each) => each.segment)

    if (letters.length <= WHOLE) return name

    return `${letters.slice(0, 40).join('')}…${letters.slice(-28).join('')}`
}

/** A name that keeps its whole text for a screen reader where the shown one is cut. */
export function PlaceName({ name }: { name: string }) {
    const shown = middleCut(name)

    if (shown === name) return <span>{name}</span>

    return (
        <span>
            <span aria-hidden="true">{shown}</span>
            <span className="sr">{name}</span>
        </span>
    )
}

export interface PlaceFieldProps {
    name: string
    /** Null for what is no environment, which is no place and has no colour. */
    color: ColorToken | null
    protected?: boolean
    /** Frozen: hatched over. The words for it stand with what can be pressed. */
    shut?: boolean
    /** What a screen reader says for the shield, in the language of the page. */
    words?: { protected: string }
    /** What stands there. */
    children?: ReactNode
}

/** The head of a place: the field of its colour, with its name. */
export function PlaceField({
    name,
    color,
    protected: guarded,
    shut,
    words = { protected: 'protected' },
    children
}: PlaceFieldProps) {
    return (
        <header
            className={shut ? 'place__head field field--shut' : 'place__head field'}
            data-place={color ?? undefined}
        >
            {/* It can be sent the focus, by what brings its place into view. */}
            <h3 className="place__name" title={name} tabIndex={-1}>
                <PlaceName name={name} />
                {guarded && <ShieldIcon />}
                {guarded && <span className="sr"> ({words.protected})</span>}
            </h3>
            {children && <div className="place__here">{children}</div>}
        </header>
    )
}
