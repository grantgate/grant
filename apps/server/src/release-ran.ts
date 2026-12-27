// SPDX-License-Identifier: Apache-2.0
// Where the releases of a page of the list ran (05 §5): the newest run of each in each environment, and what
// that environment is called.

import type { ConfigStore, NewestRun, ProjectRow, ReleaseNewestRuns, RunReadStore } from '@grantgate/db'
import { admittedConfigs, type RunViewPorts } from './run-view.ts'

/** How many of a release's runs, newest first, are looked at: the work one release can ask of the list. */
export const RUNS_LOOKED_AT = 100

/** How many configurations older than the published one a list reads, to name places that one has not. */
export const ADMITTED_READ = 5

export interface RanPorts {
    runs: Pick<RunReadStore, 'listNewestRuns'>
    configs: Pick<ConfigStore, 'getRevision'>
    log: RunViewPorts['log']
}

/** What the list says of each of these releases: their runs asked of the store once, for all of them. */
export async function whereRan(
    { runs, configs, log }: RanPorts,
    orgId: string,
    project: Pick<ProjectRow, 'id' | 'slug' | 'name' | 'publishedRevisionId'>,
    releaseIds: readonly string[]
) {
    const found = await runs.listNewestRuns({ orgId }, project.id, releaseIds, RUNS_LOOKED_AT)
    const placed = found.flatMap((release) =>
        release.runs.flatMap((run) =>
            run.environmentId === null ? [] : [{ ...run, environmentId: run.environmentId }]
        )
    )
    const names = await placeNames({ configs, log }, orgId, project, placed)

    const viewed = ({ runs, unfinished, older }: ReleaseNewestRuns) => {
        const shown = runs.flatMap(({ environmentId, id, number, status, releaseRevision }) =>
            environmentId === null
                ? []
                : [
                      {
                          id,
                          number,
                          status,
                          releaseRevision,
                          environment: { id: environmentId, name: names.get(environmentId) ?? environmentId }
                      }
                  ]
        )

        return {
            runs: shown,
            // Of the runs that were not looked at, nothing can be said.
            onlyWithoutEnvironment: shown.length === 0 && !older,
            unfinished,
            olderRunsNotRead: older
        }
    }

    const views = new Map(found.map((release) => [release.releaseId, viewed(release)]))

    return (releaseId: string) =>
        views.get(releaseId) ?? {
            runs: [],
            onlyWithoutEnvironment: false,
            unfinished: false,
            olderRunsNotRead: false
        }
}

/**
 * What the places these runs were in are called: as the published configuration names them, and for one it no
 * longer has, as a run there was admitted, newest first. A list is read again while a run goes on, and each
 * revision is read, verified and parsed: so at most `ADMITTED_READ` older ones are, whatever the list holds.
 */
async function placeNames(
    { configs, log }: Pick<RanPorts, 'configs' | 'log'>,
    orgId: string,
    project: Pick<ProjectRow, 'id' | 'slug' | 'name' | 'publishedRevisionId'>,
    runs: Array<NewestRun & { environmentId: string }>
) {
    const names = new Map<string, string>()
    const [first] = runs
    if (!first) return names

    const configOf = admittedConfigs({ store: configs, log }, orgId)
    const published = await configOf({ id: first.id, project, configRevisionId: project.publishedRevisionId })
    for (const { id, name } of published?.environments ?? []) names.set(id, name)

    const older = new Set<string>()
    for (const { id, environmentId, configRevisionId } of runs.toSorted((a, b) => b.number - a.number)) {
        if (names.has(environmentId) || configRevisionId === null) continue
        if (!older.has(configRevisionId) && older.size === ADMITTED_READ) continue
        older.add(configRevisionId)
        const config = await configOf({ id, project, configRevisionId })
        const name = config?.environments.find((each) => each.id === environmentId)?.name
        if (name !== undefined) names.set(environmentId, name)
    }

    return names
}
