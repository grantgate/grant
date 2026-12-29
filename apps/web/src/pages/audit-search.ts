// SPDX-License-Identifier: Apache-2.0
// The filters of the audit list, as its address holds them and as the API is asked them. Days are the
// reader's own, sent as times with their zone: from the start of the first day through the end of the last.

import type { AuditFilter } from '../api.ts'
import { dayOf } from './day-pick.tsx'

/** The list's filters as the URL holds them. */
export interface AuditSearch {
    project?: string
    action?: string
    /** An actor id, or a kind and id as `user:<id>`. */
    who?: string
    /** A day in the reader's zone, `2026-12-01`. */
    from?: string
    to?: string
}

const KEYS = ['project', 'action', 'who', 'from', 'to'] as const

/** A value Grant does not know is kept and sent: the server's answer says what is wrong with it. */
export function readAuditSearch(search: Record<string, unknown>): AuditSearch {
    const found: AuditSearch = {}

    for (const key of KEYS) {
        const value = search[key]

        if (typeof value === 'string' && value !== '') found[key] = value
    }

    return found
}

/**
 * A day of the address as the API takes it, on the reader's calendar: from its start for `from`, to its
 * end for `to`, both days included. Anything else is sent as written, for the server to say what is wrong.
 */
export function dayInstant(value: string, endOfDay: boolean) {
    const day = dayOf(value)
    if (!day) return value
    const at = new Date(
        day.year,
        day.month - 1,
        day.day,
        endOfDay ? 23 : 0,
        endOfDay ? 59 : 0,
        endOfDay ? 59 : 0,
        endOfDay ? 999 : 0
    )

    // The API reads no year after 9999.
    return new Date(Math.min(at.getTime(), Date.UTC(9999, 11, 31, 23, 59, 59, 999))).toISOString()
}

/** A project's own page reads no project filter of its own: its project is the one the address holds. */
export const readProjectAuditSearch = (search: Record<string, unknown>): Omit<AuditSearch, 'project'> => {
    const { project: _, ...rest } = readAuditSearch(search)

    return rest
}

/** The query key of the log, by the person it is read for: their read may hold what another's may not. */
export const auditQueryKey = (
    viewer: string,
    org: string,
    project: string | undefined,
    filter: AuditFilter
) => ['audit', viewer, org, project ?? null, filter] as const

/** The filters as the audit API names them; a project's own page always names that project. */
export function filterOf(search: AuditSearch, fixedProject?: string): AuditFilter {
    const project = fixedProject ?? search.project

    return {
        ...(project && { project }),
        ...(search.who && { actor: search.who }),
        ...(search.action && { action: search.action }),
        ...(search.from && { from: dayInstant(search.from, false) }),
        ...(search.to && { to: dayInstant(search.to, true) })
    }
}
