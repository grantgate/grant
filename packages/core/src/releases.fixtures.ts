// SPDX-License-Identifier: Apache-2.0
// Release types and an in-memory release repository for core's tests. The repository records every write,
// so a test can check what an announce wrote; the db package's contract tests cover the real stores.

import type { ReleaseType } from '@grantgate/config-model'
import type {
    CreateReleaseResult,
    NewRelease,
    ReleaseRecord,
    ReleaseRepository,
    ReleaseUpdate,
    ReleaseWrite
} from './ports.ts'

type Overrides = Omit<Partial<ReleaseType>, 'matching' | 'lifecycle'> & {
    pattern?: string
    syntax?: 'glob' | 'regex'
    branches?: string[]
    lifecycle?: Partial<ReleaseType['lifecycle']>
}

/** A release type with every default filled in, as a published revision has it. */
export function releaseType(id: string, overrides: Overrides = {}): ReleaseType {
    const { pattern, syntax, branches, lifecycle, ...rest } = overrides

    return {
        id,
        name: id,
        description: '',
        detection: { sources: [{ kind: 'api', conclusion: ['success'] }] },
        matching: {
            tagPattern: { syntax: syntax ?? 'glob', value: pattern ?? `${id}-v*` },
            branches: branches ?? [],
            paths: []
        },
        version: { scheme: 'semver' },
        fields: [],
        enrich: {
            authors: true,
            pullRequests: true,
            changedPaths: false,
            compareBase: 'previous_release',
            maxCommits: 250
        },
        lifecycle: { supersede: true, readyOn: 'announce', reannounce: 'update', ...lifecycle },
        ...rest
    } as ReleaseType
}

export interface MemoryReleases extends ReleaseRepository {
    releases: ReleaseRecord[]
    writes: Array<{ kind: 'create' | 'update'; write: ReleaseWrite; update?: ReleaseUpdate }>
    /** The next create finds the release already there (another announce won the race). */
    raceNextCreate(record: ReleaseRecord): void
    /** The next n updates lose (someone wrote the release in between). */
    loseNextUpdates(n: number): void
}

export function memoryReleases(): MemoryReleases {
    const releases: ReleaseRecord[] = []
    const writes: MemoryReleases['writes'] = []
    let raced: ReleaseRecord | undefined
    let losing = 0

    return {
        releases,
        writes,
        raceNextCreate: (record) => {
            raced = record
        },
        loseNextUpdates: (n) => {
            losing = n
        },
        async findRelease(projectId, typeId, tag) {
            return releases.find(
                (release) =>
                    release.projectId === projectId && release.releaseTypeId === typeId && release.tag === tag
            )
        },
        async createRelease(release: NewRelease, write): Promise<CreateReleaseResult> {
            if (raced) {
                const existing = raced

                raced = undefined
                releases.push(existing)
                return { created: false, existing }
            }

            const record: ReleaseRecord = {
                ...release,
                supersededBy: null,
                enrichedAt: null,
                updatedAt: release.createdAt
            }

            releases.push(record)
            writes.push({ kind: 'create', write })
            return { created: true, release: record }
        },
        async updateRelease(update, write) {
            const index = releases.findIndex((release) => release.id === update.id)
            const current = releases[index]

            if (losing > 0) {
                losing -= 1
                return undefined
            }

            if (
                !current ||
                current.revision !== update.expected.revision ||
                current.status !== update.expected.status
            ) {
                return undefined
            }

            const next: ReleaseRecord = { ...current, ...update.set, updatedAt: update.now } as ReleaseRecord

            releases[index] = next
            writes.push({ kind: 'update', write, update })
            return next
        }
    }
}
