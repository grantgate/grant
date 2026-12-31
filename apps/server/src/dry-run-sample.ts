// SPDX-License-Identifier: Apache-2.0
// A release made up to try an action against (US-024): a tag and fields a person types, judged as an
// announcement of them would be, and kept nowhere.

import type { ReleaseType } from '@grantgate/config-model'
import {
    type AnnounceError,
    announceRelease,
    type Clock,
    type FieldIssue,
    type ReleaseRecord,
    type ReleaseRepository
} from '@grantgate/core'

/** What a sample and the run it would have stand for an id: no real one can be it. */
export const NO_ID = '00000000-0000-0000-0000-000000000000'

export interface Sample {
    tag: string
    type?: string | undefined
    commit?: string | undefined
    fields?: Record<string, unknown> | undefined
}

/**
 * The type's rules that judge a release: its tag pattern, version and fields. Where it would come from and on
 * which branch are not asked, as a sample comes from nowhere, and its fields are given by key.
 */
const asTyped = (type: ReleaseType): ReleaseType => ({
    ...type,
    detection: { ...type.detection, sources: [{ kind: 'api', conclusion: ['success', 'failure'] }] },
    matching: { ...type.matching, branches: [] },
    fields: type.fields.map(({ from: _, ...field }) => field)
})

export async function sampleRelease(
    sample: Sample,
    {
        orgId,
        projectId,
        revisionId,
        releaseTypes,
        actor,
        clock
    }: {
        orgId: string
        projectId: string
        revisionId: string
        releaseTypes: readonly ReleaseType[]
        actor: string
        clock: Clock
    }
): Promise<
    { ok: true; release: ReleaseRecord; warnings: FieldIssue[] } | { ok: false; error: AnnounceError }
> {
    let made: ReleaseRecord | undefined
    // Holds what the announcement would have written, and nothing else: there is no release before it.
    const releases: ReleaseRepository = {
        findRelease: async () => undefined,
        createRelease: async (release) => {
            made = {
                authors: [],
                changes: [],
                changesCount: 0,
                buildUrl: null,
                buildAttempt: null,
                ...release,
                supersededBy: null,
                enrichedAt: null,
                updatedAt: release.createdAt,
                rowVersion: 1,
                buildPending: false
            }
            return { created: true, release: made }
        },
        updateRelease: async () => undefined
    }
    const result = await announceRelease(
        { releases, clock, ids: { next: () => NO_ID } },
        {
            orgId,
            projectId,
            configRevisionId: revisionId,
            releaseTypes: releaseTypes.map(asTyped),
            source: { kind: 'api' },
            tag: sample.tag,
            ...(sample.type !== undefined && { typeId: sample.type }),
            ...(sample.commit !== undefined && { commitSha: sample.commit }),
            payload: { fields: sample.fields ?? {} },
            actor
        }
    )

    if (!result.ok) return { ok: false, error: result.error }
    if (!made) throw new Error('A sample release was not made.')

    return { ok: true, release: made, warnings: result.warnings }
}
