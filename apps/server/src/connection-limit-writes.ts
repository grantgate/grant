// SPDX-License-Identifier: Apache-2.0
// What a write of a connection's limits is judged by: whether it changes them, and whether it loosens them,
// which asks for a passkey.

import type { ConnectionLimits } from '@grantgate/config-model'

/** A list may name this many projects. */
export const MAX_LIMIT_PROJECTS = 1000

/** The same list: order, case and repeats say nothing, and no list is not an empty one. */
export function sameProjects(a: readonly string[] | null, b: readonly string[] | null): boolean {
    if (a === null || b === null) return a === b
    const one = new Set(a.map((id) => id.toLowerCase()))
    const other = new Set(b.map((id) => id.toLowerCase()))

    return one.size === other.size && [...one].every((id) => other.has(id))
}

/** Whether something may be sent after the change that might not before it. */
export function loosens(before: ConnectionLimits, after: ConnectionLimits): boolean {
    if (before.protectedOnly && !after.protectedOnly) return true
    if (before.projectIds === null) return false
    if (after.projectIds === null) return true
    const listed = new Set(before.projectIds.map((id) => id.toLowerCase()))

    return after.projectIds.some((id) => !listed.has(id.toLowerCase()))
}
