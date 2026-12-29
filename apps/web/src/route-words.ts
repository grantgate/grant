// SPDX-License-Identifier: Apache-2.0
// The routes of a document (03 §11), and when each one takes an event, in words.

import { readRows } from '@grantgate/expression/rows'
import type { TFunction } from 'i18next'
import { isItemList, member } from './draft-document.ts'
import type { Item } from './environment-facts.ts'
import { declaredFieldsOf } from './release-fields.ts'
import { rowsWords } from './rule-words.ts'

/**
 * The events a route is ever asked about, and the statuses they then have: a run's card is posted for some
 * of its states only, and a release's when it is ready or has failed. A test holds both to `core`.
 */
export const ROUTED_EVENTS = [
    'release.ready',
    'release.failed',
    'run.awaiting_approval',
    'run.started',
    'run.finished'
] as const
export const ROUTED_STATUSES = [
    'ready',
    'failed',
    'awaiting_approval',
    'running',
    'succeeded',
    'timed_out',
    'dispatch_failed',
    'cancelled'
] as const

export const routeItems = (document: unknown): Item[] => {
    const list = member(document, 'routing')

    return isItemList(list) ? list : []
}

/** The release fields of the project, as a route names them: under the event's release. */
export const eventFields = (document: unknown) =>
    Object.fromEntries(
        Object.entries(declaredFieldsOf(document)).map(([name, kind]) => [`event.${name}`, kind])
    )

export type RouteWhen =
    | { kind: 'every' | 'none' | 'unwritable' }
    | { kind: 'words'; words: string }
    | { kind: 'code'; code: string }

/** When a route takes an event: in words where the condition can be shown as rows, else as it is written. */
export function routeWhen(document: unknown, when: unknown, t: TFunction<'build'>): RouteWhen {
    if (when !== undefined && typeof when !== 'string') return { kind: 'unwritable' }
    if (!when?.trim()) return { kind: 'none' }
    const read = readRows(when, eventFields(document), 'event')
    if (!('rows' in read)) return { kind: 'code', code: when }

    return read.rows.items.length
        ? { kind: 'words', words: rowsWords(document, read.rows, t) }
        : { kind: 'every' }
}
