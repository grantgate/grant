// SPDX-License-Identifier: Apache-2.0
// How the places of a release are laid out by their number and `order`, what the gate before each asks for,
// and which comes next. It reads nothing: what was read is handed to it.

import { type RunStatus, TERMINAL_RUN_STATUSES } from '@grantgate/config-model'
import type { GateProps } from '@grantgate/ui'
import type { TFunction } from 'i18next'
import type { ActionPlace, Blocked, ListedRun } from '../api.ts'
import { shownWords } from '../server-words.ts'

export type Placed = ActionPlace & { environment: NonNullable<ActionPlace['environment']> }

export const isPlaced = (place: ActionPlace): place is Placed => place.environment !== null

/** The line stands upright from this many places. */
const UPRIGHT = 5

export interface Layout {
    shape: 'one' | 'row' | 'fork' | 'upright'
    columns: number
    /** The most places in one step. */
    rows: number
    /** Where each stands, by environment id, where a step has several places. */
    at: Map<string, { column: number; row: number; last: boolean }>
    forked: Set<string>
}

/** Places with one `order` are one step of the line. */
function steps(places: Placed[]) {
    const all: Placed[][] = []

    for (const place of places) {
        const step = all.at(-1)

        if (step && step[0]?.environment.order === place.environment.order) step.push(place)
        else all.push([place])
    }

    return all
}

export function layoutOf(places: Placed[]): Layout {
    const plain = { at: new Map(), forked: new Set<string>() }
    if (places.length >= UPRIGHT) return { shape: 'upright', columns: 1, rows: 1, ...plain }

    const line = steps(places)
    const [first, second] = line
    const shape =
        line.length <= 1
            ? 'one'
            : line.length === 2 && first?.length === 1 && (second?.length ?? 0) > 1
              ? 'fork'
              : 'row'
    const columns = shape === 'one' ? 1 : line.length
    const rows = Math.max(1, ...line.map((step) => step.length))
    if (rows === 1) return { shape, columns, rows, ...plain }

    for (const [column, step] of line.entries()) {
        for (const [row, place] of step.entries()) {
            const id = place.environment.id
            plain.at.set(id, { column: column + 1, row: row + 1, last: row === step.length - 1 })
            if (step.length > 1) plain.forked.add(id)
        }
    }

    return { shape, columns, rows, ...plain }
}

/** The approvals a run takes at the least, where any of these takes one. */
function approvalGate(offers: ActionPlace['actions'], t: TFunction<'operate'>): GateProps | undefined {
    const needed = Math.min(...offers.map((offer) => offer.approvalsRequired))
    if (offers.length === 0 || needed === 0) return undefined

    return { state: 'approval', title: t('releases.gateApprovals', { count: needed }) }
}

/** A refusal of the person, which says nothing of the place: it stands in for a freeze or a lock. */
const ofPerson = (blocked: Blocked | null) =>
    blocked?.code === 'auth.forbidden' || blocked?.code === 'run.not_in_run_list'

/** What a place's gate asks for. None where there is nothing to say. */
export function gateOf(place: ActionPlace, t: TFunction<'operate'>): GateProps | undefined {
    if (place.blocked) {
        const { text, lang } = shownWords(place.blocked.words, 'title', place.blocked.title)

        return { state: 'shut', title: text, lang }
    }

    const offers = place.actions.filter((offer) => !ofPerson(offer.blocked))
    // Where each refuses the person, nothing here can be called open.
    if (offers.length === 0) return approvalGate(place.actions, t)

    const free = offers.filter((offer) => !offer.blocked)

    if (free.length === 0) {
        const all = (code: string) => offers.every((offer) => offer.blocked?.code === code)

        if (all('run.freeze_active')) return { state: 'frozen', title: t('releases.gateFrozen') }
        if (all('run.lock_conflict')) return { state: 'locked', title: t('releases.gateLocked') }

        return { state: 'shut', title: t('releases.gateShut') }
    }

    return approvalGate(free, t) ?? { state: 'open', title: t('releases.gateOpen') }
}

/**
 * The build a run was of where that is not this one, and undefined where it is, or where the run kept none.
 */
export const otherBuild = (run: Pick<ListedRun, 'releaseRevision'> | null | undefined, revision: number) =>
    run && run.releaseRevision !== null && run.releaseRevision !== revision ? run.releaseRevision : undefined

/**
 * The newest run of this release in each place, by environment id: of this build where the place has one,
 * since a run of another build says nothing of what this one did there.
 */
export function latestRuns(runs: ListedRun[], revision: number) {
    const latest = new Map<string, ListedRun>()
    const ofThis = (run: ListedRun) => Number(run.releaseRevision === revision)

    for (const run of runs) {
        const id = run.environment?.id
        if (!id) continue
        const held = latest.get(id)
        if (!held || (ofThis(run) - ofThis(held) || run.number - held.number) > 0) latest.set(id, run)
    }

    return latest
}

const FINISHED: readonly RunStatus[] = TERMINAL_RUN_STATUSES

/**
 * The next place for this release: the first with something to press where this build has not succeeded. While
 * a run of this build is under way, nothing further along the line is next. With none such: the place under
 * way, else the first with something to press, else the first there is.
 */
export function nextPlace(places: Placed[], latest: Map<string, ListedRun>, revision: number) {
    const ran = (place: Placed) => {
        const run = latest.get(place.environment.id)

        return run?.releaseRevision === revision ? run.status : undefined
    }
    const underWay = places.find((place) => {
        const status = ran(place)

        return status !== undefined && !FINISHED.includes(status)
    })
    const pressable = places.filter((place) => place.actions.some((offer) => !offer.blocked))
    const next = pressable.find((place) => {
        if (underWay && place.environment.order > underWay.environment.order) return false
        const status = ran(place)

        return status === undefined || (FINISHED.includes(status) && status !== 'succeeded')
    })

    return (next ?? underWay ?? pressable[0] ?? places[0])?.environment.id
}
