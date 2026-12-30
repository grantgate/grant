// SPDX-License-Identifier: Apache-2.0
// Where the listed releases ran, which the list says with each: in the order of the line, and read again while
// a run of one is unfinished.

import { COLOR_TOKENS, type ColorToken, type RunStatus, TERMINAL_RUN_STATUSES } from '@grantgate/config-model'
import type { ListedRelease, PublishedConfig } from '../api.ts'
import { isLive } from '../live-state.ts'
import { READ_EVERY, READ_LIVE, READ_WAITING } from './release-runs.tsx'
import { otherBuild } from './release-shape.ts'

export interface Place {
    id: string
    name: string
    color: ColorToken
    protected: boolean
}

/**
 * The environments of the published configuration in the order of the line, read loosely: a published
 * document passed every check, so this is what it says.
 */
export function placesOf(config: PublishedConfig | null | undefined): Place[] {
    const listed = config?.document.environments
    const places = (Array.isArray(listed) ? listed : []).flatMap((each) => {
        const { id, name, order, color, protected: guarded } = (each ?? {}) as Record<string, unknown>
        if (typeof id !== 'string') return []

        return [
            {
                id,
                name: typeof name === 'string' ? name : id,
                order: typeof order === 'number' ? order : 0,
                color: COLOR_TOKENS.find((token) => token === color) ?? 'gray',
                protected: guarded === true
            }
        ]
    })

    return places.sort((left, right) => left.order - right.order)
}

/**
 * Each place a release ran in, with how it stands there. A place the configuration no longer has keeps the
 * name the server gave, after those it has.
 */
export function ranIn({ revision, ran }: Pick<ListedRelease, 'revision' | 'ran'>, places: Place[]) {
    const runs = new Map(ran.runs.map((run) => [run.environment.id, run]))
    const known = new Set(places.map((place) => place.id))
    const gone = ran.runs.flatMap(({ environment }) =>
        known.has(environment.id) ? [] : [{ ...environment, color: 'gray' as const, protected: false }]
    )

    return [...places, ...gone].flatMap((place) => {
        const run = runs.get(place.id)

        return run ? [{ place, status: run.status, build: otherBuild(run, revision) }] : []
    })
}

const FINISHED: readonly RunStatus[] = TERMINAL_RUN_STATUSES
const WAITS: readonly RunStatus[] = ['awaiting_approval', 'blocked']

/** How soon the list is read again: as a release's page reads its runs, and never once all are over. */
export function listEvery(releases: ListedRelease[]) {
    const open = releases.filter(({ ran }) => ran.unfinished)
    if (open.length === 0) return false

    const going = open.flatMap(({ ran }) => ran.runs).filter(({ status }) => !FINISHED.includes(status))
    // A run that is not among those shown leaves no more to go by than that it has not finished.
    if (isLive()) {
        const blocked = going.length > 0 && going.every(({ status }) => status === 'blocked')

        return blocked ? READ_LIVE : READ_WAITING
    }

    return going.some(({ status }) => !WAITS.includes(status)) ? READ_EVERY : READ_WAITING
}
