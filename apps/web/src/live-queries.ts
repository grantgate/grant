// SPDX-License-Identifier: Apache-2.0
// What an event makes a tab read again, by the keys its queries go by. Only what is on screen is asked for;
// the rest is read when it is next shown.

import type { InfiniteData, Query, QueryClient, QueryKey } from '@tanstack/react-query'
import { isRefused, type Project } from './api.ts'
import type { LiveEvent } from './live.ts'
import { isWaiting } from './pages/release-runs.tsx'

/**
 * What shows runs and releases. A write of a release or a configuration may end other runs without naming
 * them, so every such event reads all of these.
 */
const ACTIVITY = [
    'runs',
    'run-filters',
    'run',
    'release-runs',
    'release-actions',
    'releases',
    'release',
    'card-releases',
    'card-release',
    'overview'
]
const DOCUMENTS = ['config', 'draft', 'revision-history', 'setup-checklist']

/** Where a key names its project, by id or slug. */
const PROJECT_AT: Record<string, number> = {
    runs: 2,
    'run-filters': 2,
    run: 2,
    releases: 2,
    'card-releases': 2,
    config: 2,
    draft: 2,
    'setup-checklist': 2,
    'revision-history': 3
}
/** Where a key names a release, whose project is then the one the release was last read with. */
const RELEASE_AT: Record<string, number> = {
    release: 2,
    'card-release': 2,
    'release-runs': 2,
    'release-actions': 3
}

const reads = (kind: LiveEvent['kind'], name: string) => {
    if (kind === 'draft') return name === 'draft' || name === 'revision-history'
    // The setup checklist asks for a first release.
    if (kind === 'release') return ACTIVITY.includes(name) || name === 'setup-checklist'
    if (kind === 'run') return ACTIVITY.includes(name)

    return ACTIVITY.includes(name) || DOCUMENTS.includes(name)
}

/** Whether an event is about what a key reads, for the organization the tab follows. */
function touches(
    client: QueryClient,
    event: LiveEvent,
    key: QueryKey,
    org: string,
    projects: readonly Project[]
) {
    const name = String(key[0])
    if (!key.includes(org)) return false
    // What has happened does not change, and the latest of it comes with the run: only its own history.
    if (name === 'run-events') return event.kind === 'run' && key[2] === event.runId
    if (!reads(event.kind, name)) return false
    if (!('projectId' in event)) return true

    const project = projects.find((each) => each.id === event.projectId)
    // Not known here by any name: read, to be safe.
    if (!project) return true

    const release = RELEASE_AT[name]
    if (release !== undefined) {
        const read = client.getQueryData<{ project?: { id: string } }>(['release', org, key[release]])

        return !read?.project || read.project.id === project.id
    }
    const at = PROJECT_AT[name]
    if (at === undefined) return true
    const named = String(key[at]).toLowerCase()

    return (
        named === project.id ||
        named === project.slug ||
        // A name no project has, as after a rename: it may well be this one.
        !projects.some((each) => named === each.id || named === each.slug)
    )
}

/** The readings of long lists that wait their turn, one for each. */
export type Waiting = Map<Query, ReturnType<typeof setTimeout>>

/** How many requests reading a query takes: one for each page it has loaded. */
const pagesOf = (query: Query) => (query.state.data as InfiniteData<unknown> | undefined)?.pages?.length ?? 1

/**
 * Reads a list with older pages loaded, whole and no sooner than a second a page after it was last read: at
 * most a request a second for each list, however much is told. A read under way is not joined or cut off, as
 * it may have left before the change: this one follows it.
 */
function readLong(client: QueryClient, query: Query, wanted: (query: Query) => boolean, waiting: Waiting) {
    // One waits already, and sees this change too.
    if (waiting.has(query)) return

    const apart = pagesOf(query) * 1000
    const busy = query.state.fetchStatus === 'fetching'
    const last = Math.max(query.state.dataUpdatedAt, query.state.errorUpdatedAt)
    const wait = busy ? apart : last + apart - Date.now()

    if (wait <= 0) {
        const read = client.invalidateQueries({ predicate: (each) => each === query && wanted(each) })
        // Not begun where the list waits as the server asked, or was refused.
        if (query.state.fetchStatus !== 'fetching') return
        void read.then(() => {
            // "Load more" took its place, which reads none of the pages that are here: they are read after it.
            if (query.state.fetchMeta?.fetchMore) readLong(client, query, wanted, waiting)
        })
        return
    }
    waiting.set(
        query,
        setTimeout(() => {
            waiting.delete(query)
            readLong(client, query, wanted, waiting)
        }, wait)
    )
}

export async function readAgain(
    client: QueryClient,
    org: string,
    events: readonly LiveEvent[],
    waiting: Waiting = new Map()
) {
    const projects = client.getQueryData<Project[]>(['projects', org]) ?? []
    // Not what waits as the server asked, nor what it refused.
    const wanted = (query: Query) =>
        !isWaiting(query.state) &&
        !isRefused(query.state.error) &&
        events.some((event) => touches(client, event, query.queryKey, org, projects))
    const found = client.getQueryCache().findAll({ predicate: wanted })
    // One that is not on screen costs no request now: it is only marked, like any other.
    const long = new Set(found.filter((query) => query.isActive() && pagesOf(query) > 1))
    for (const query of long) readLong(client, query, wanted, waiting)
    // What is under way may have been answered before the change, and reading it again only joins it: those
    // are asked once more when it is in. It is never cut off, or "Load more" would do nothing.
    const under = new Set(found.filter(({ state }) => state.fetchStatus === 'fetching'))
    const others = (query: Query) => !long.has(query) && wanted(query)

    await client.invalidateQueries({ predicate: others }, { cancelRefetch: false })
    if (under.size === 0) return
    await client.invalidateQueries(
        { predicate: (query) => under.has(query) && others(query) },
        { cancelRefetch: false }
    )
}
