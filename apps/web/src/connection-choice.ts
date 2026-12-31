// SPDX-License-Identifier: Apache-2.0
// What a choice of connection says of the limits on it: that this project may not use it, or that it sends
// only to protected environments where an action has others (CFG-215, CFG-216).

import type { TFunction } from 'i18next'
import type { Place } from './action-facts.ts'
import type { ConnectionView } from './api.ts'
import { joinNames } from './builder-words.ts'

type Limited = Pick<ConnectionView, 'projectMayUse' | 'protectedOnly'>

/** Only where the server said so: to who may not be told, it says nothing. */
export const shut = (row: Limited | undefined) => row?.projectMayUse === false

/** The environments of an action nothing is sent for through this connection; undefined where all are sent. */
function unsent(row: Limited | undefined, places: readonly Place[]) {
    if (!row?.protectedOnly) return undefined
    const open = places.filter((place) => !place.protected)

    return places.length > 0 && open.length === 0 ? undefined : { open, all: open.length === places.length }
}

/** A connection as a choice names it. `places` are the action's; a channel has none to name. */
export function choiceName(
    name: string,
    row: Limited | undefined,
    t: TFunction<'build'>,
    places?: readonly Place[]
) {
    if (shut(row)) return t('through.shutChoice', { name })

    return places && unsent(row, places) ? t('through.protectedChoice', { name }) : name
}

/**
 * What to say under a choice of connection: of the one chosen, else why some of `rows` cannot be. Nothing
 * where there is nothing to say.
 */
export function choiceHelp(
    rows: readonly Limited[],
    chosen: Limited | undefined,
    t: TFunction<'build'>,
    places?: readonly Place[]
) {
    if (shut(chosen)) return t('through.shutChosen')
    const left = places && unsent(chosen, places)
    if (left) {
        return left.all
            ? t('through.noneSent')
            : t('through.someNotSent', {
                  places: joinNames(
                      left.open.map((place) => place.name),
                      t
                  )
              })
    }

    return rows.some(shut) ? t('through.shutHelp') : undefined
}
