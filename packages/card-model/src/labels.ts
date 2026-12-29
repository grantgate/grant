// SPDX-License-Identifier: Apache-2.0
// The words of a card's buttons for actions, each with its environment where one is named: as short as a
// button takes, and still told apart. A release's card and the preview of one in the dashboard read the same.

import { VALUE_LIMITS } from './render.ts'
import { elide, graphemeLength, truncate } from './text.ts'

const SEPARATOR = ' · '
/** The least of an action's label kept beside a long environment name. */
const ACTION_ROOM = 8

type Cut = (text: string, limit: number) => string

const cutEnd: Cut = (text, limit) => truncate(text, limit).text

/**
 * A label in what a button holds. The environment's name tells two buttons of one action apart, so the
 * action's label gives way first; a name that leaves it almost nothing is cut too, in its middle.
 */
function fitted(
    action: string,
    environment: string | null,
    cut: Cut,
    limit: number = VALUE_LIMITS.buttonLabel
) {
    if (environment === null) return cut(action, limit)

    const room = limit - SEPARATOR.length
    const name = elide(environment, room - Math.min(graphemeLength(action), ACTION_ROOM))

    return `${cut(action, room - graphemeLength(name))}${SEPARATOR}${name}`
}

/** The buttons' labels, no two of which read the same unless their words in full do. */
export function buttonLabels(words: ReadonlyArray<{ action: string; environment: string | null }>) {
    const full = words.map(({ action, environment }) => `${action}${SEPARATOR}${environment}`)
    /** Whether a button of other words reads as the one at `at` does. */
    const alike = (labels: readonly string[], at: number) =>
        labels.some((label, other) => label === labels[at] && full[other] !== full[at])
    const ends = words.map(({ action, environment }) => fitted(action, environment, cutEnd))
    // Names that differ at their end stay apart when the middle is what is left out.
    const middles = words.map(({ action, environment }, at) =>
        alike(ends, at) ? fitted(action, environment, elide) : (ends[at] as string)
    )

    return words.map(({ action, environment }, at) => {
        if (!alike(middles, at)) return middles[at] as string

        // Cut alike whatever is left out: the button's place on the card tells them apart.
        const place = ` ${at + 1}`

        return `${fitted(action, environment, elide, VALUE_LIMITS.buttonLabel - place.length)}${place}`
    })
}
