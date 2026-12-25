// SPDX-License-Identifier: Apache-2.0
// Working through a checklist run (.plan/11 §19): what is ticked, what success still needs, and who may work
// on it. Pure: the server judges the person, and the store writes.

import type { ProjectRole } from '@grantgate/config-model'

/** What of a checklist's settings decides these, from the revision its run was admitted with. */
export interface ChecklistRules {
    items: readonly { id: string; required: boolean }[]
    completedBy: 'requester' | 'runners' | readonly ProjectRole[]
    requireAllRequired: boolean
}

/** Who ticked an item, as `user:<id>`, and when. */
export interface ChecklistTick {
    by: string
    at: string
}

/** The items the run keeps as ticked, of those the checklist has. */
export function checklistTicks(
    { items }: Pick<ChecklistRules, 'items'>,
    executorState: Record<string, unknown> | null
): Map<string, ChecklistTick> {
    const kept = (executorState?.items ?? {}) as Record<string, Partial<ChecklistTick> | undefined>

    return new Map(
        items.flatMap(({ id }) => {
            const { by, at } = (Object.hasOwn(kept, id) ? kept[id] : undefined) ?? {}
            return typeof by === 'string' && typeof at === 'string' ? [[id, { by, at }] as const] : []
        })
    )
}

/** The items a success still needs, in the order of the checklist. */
export function missingForSuccess<Item extends ChecklistRules['items'][number]>(
    { items, requireAllRequired }: { items: readonly Item[]; requireAllRequired: boolean },
    ticks: ReadonlyMap<string, ChecklistTick>
): Item[] {
    return requireAllRequired ? items.filter(({ id, required }) => required && !ticks.has(id)) : []
}

export interface ChecklistPerson {
    /** Asked for this run. */
    isRequester: boolean
    /** May run its action now: the permission, and the action's run list. */
    mayRun: boolean
    /** The project roles they hold now, with those that come with them. */
    roles: readonly ProjectRole[]
}

/** Whether `completedBy` lets this person tick and finish. A role it lists is enough by itself. */
export function mayWorkOnChecklist(
    completedBy: ChecklistRules['completedBy'],
    { isRequester, mayRun, roles }: ChecklistPerson
): boolean {
    if (completedBy === 'runners') return mayRun
    if (completedBy === 'requester') return isRequester && mayRun

    return completedBy.some((role) => roles.includes(role))
}
