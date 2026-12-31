// SPDX-License-Identifier: Apache-2.0
// What a write of a connection's limits is judged by: whether it loosens them, which asks for a passkey,
// and what published configurations it would stop, which is told before it is saved.

import { createHash } from 'node:crypto'
import {
    type ConnectionLimits,
    type ConnectionUse,
    connectionRefusal,
    connectionUses,
    parseConfig
} from '@grantgate/config-model'
import type { ConfigStore, ConnectionStore, ProjectRow } from '@grantgate/db'

/** A list may name this many projects. */
export const MAX_LIMIT_PROJECTS = 1000

/** Published configurations read for one answer. Projects past it are counted and not read. */
export const PROJECTS_READ = 100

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

/** One place of a published configuration that would no longer go through the connection. */
export interface StoppedUse {
    kind: 'source' | 'health' | 'input' | 'action' | 'channel'
    /** Of the source, environment, action or channel; an input's is its action's. */
    id: string
    input?: string
    /** The environments lost, where others still go through. */
    environments?: string[]
}

export interface Stops {
    projects: { id: string; slug: string; name: string; uses: StoppedUse[] }[]
    /** Projects that use the connection, past the most read for one answer: they were not looked into. */
    unread: number
    /** Projects newly not allowed that keep secret values for it, which would be sent nowhere. */
    keptSecretProjects: number
}

/** What is lost of one use: undefined where nothing is that was not lost already. */
function lost(
    use: ConnectionUse,
    projectId: string,
    before: ConnectionLimits,
    after: ConnectionLimits
): StoppedUse | undefined {
    const newly = (environment: { protected: boolean } | null | 'not_judged') =>
        connectionRefusal(after, projectId, environment) !== undefined &&
        connectionRefusal(before, projectId, environment) === undefined
    // Ids of these items hold no colon.
    const [kind, id = '', input] = use.place.split(':') as [StoppedUse['kind'], string?, string?]
    const place = { kind, id, ...(input !== undefined && { input }) }

    if (use.environments === 'not_judged') return newly('not_judged') ? place : undefined
    if (use.environments.length === 0) return newly(null) ? place : undefined

    const gone = use.environments.filter(newly)
    if (gone.length === 0) return undefined

    const some = use.environments.some((each) => connectionRefusal(after, projectId, each) === undefined)

    return some ? { ...place, environments: gone.map((environment) => environment.id) } : place
}

export type StopReads = Pick<ConfigStore, 'connectionUsages' | 'getPublished'> &
    Pick<ConnectionStore, 'projectsKeeping'>

/**
 * What the change from `before` to `after` stops of what is published, with the code that confirms it was
 * told; undefined where it stops nothing. `projects` are the organization's. Drafts are not counted.
 */
export async function stoppedUses(
    store: StopReads,
    scope: { orgId: string },
    connectionId: string,
    projects: readonly ProjectRow[],
    before: ConnectionLimits,
    after: ConnectionLimits
): Promise<{ stops: Stops; confirm: string } | undefined> {
    const disallowed = (id: string) =>
        connectionRefusal(after, id, 'not_judged') !== undefined &&
        connectionRefusal(before, id, 'not_judged') === undefined
    const protecting = after.protectedOnly && !before.protectedOnly
    const using = new Set((await store.connectionUsages(scope, connectionId)).map((use) => use.projectId))
    // Those the change can touch: newly left off, or still allowed as the connection turns protected only.
    const touched = projects
        .filter(
            ({ id, archived, publishedRevisionId }) =>
                !archived &&
                publishedRevisionId !== null &&
                using.has(id) &&
                (disallowed(id) || (protecting && !connectionRefusal(after, id, 'not_judged')))
        )
        .sort((a, b) => (a.slug < b.slug ? -1 : 1))
    const found: Stops['projects'] = []

    for (const project of touched.slice(0, PROJECTS_READ)) {
        const published = await store.getPublished(project.id)
        // One that cannot be read sends nothing as it is, so nothing of it stops.
        const config = published && parseConfig(published.document).config
        if (!config) continue

        const uses = connectionUses(config)
            .filter((use) => use.connection === connectionId)
            .flatMap((use) => lost(use, project.id, before, after) ?? [])

        if (uses.length > 0) {
            found.push({ id: project.id, slug: project.slug, name: project.name, uses })
        }
    }

    const unread = touched.slice(PROJECTS_READ)

    if (found.length === 0 && unread.length === 0) return undefined

    const keptSecretProjects = (await store.projectsKeeping(scope, connectionId)).filter(disallowed).length
    // What was told, so that a yes to it is not a yes to something published since.
    const told = [
        found.map(({ id, uses }) => [id, uses]),
        unread.map(({ id, publishedRevisionId }) => [id, publishedRevisionId]),
        keptSecretProjects
    ]
    const confirm = createHash('sha256').update(JSON.stringify(told)).digest('hex').slice(0, 32)

    return { stops: { projects: found, unread: unread.length, keptSecretProjects }, confirm }
}
