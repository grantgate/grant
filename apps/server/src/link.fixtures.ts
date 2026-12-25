// SPDX-License-Identifier: Apache-2.0
// A project with a published configuration and a ready release, for the chat link and hook tests.

import {
    diffConfig,
    documentHash,
    parseConfig,
    projectConfig,
    SCHEMA_VERSION,
    summarizeChanges
} from '@grantgate/config-model'
import { type IdGenerator, parseVersion, type ReleaseVersion, versionSortKey } from '@grantgate/core'
import type { Store } from '@grantgate/db'

export const releaseType = {
    id: 'web',
    name: 'Web',
    detection: { sources: [{ kind: 'api' }] },
    matching: { tagPattern: { value: 'v*' } }
}

export const ship = {
    id: 'ship',
    label: 'Ship',
    style: 'primary',
    availability: { releaseTypes: ['web'], environments: ['staging', 'production'] },
    executor: { kind: 'manual.checklist' }
}

interface Fixture {
    store: Store
    ids: IdGenerator
    now: Date
    orgId: string
    projectId: string
}

/** Publishes the configuration on top of `base`, and answers the new revision's id. */
export async function publishConfig(
    { store, ids, now, orgId, projectId }: Fixture,
    base: string | null,
    actions: object[] = [ship],
    /** More of the document, or another of what is above. */
    more: object = {}
): Promise<string> {
    const { config, issues } = parseConfig({
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web' },
        environments: [
            { id: 'staging', name: 'Staging' },
            { id: 'production', name: 'Production', protected: true }
        ],
        releaseTypes: [releaseType],
        actions,
        rules: [],
        ...more
    })

    if (!config) throw new Error(JSON.stringify(issues))

    const id = ids.next()

    await store.openDraft({
        id,
        orgId,
        projectId,
        baseRevisionId: base,
        document: config,
        schemaVersion: SCHEMA_VERSION,
        authorId: 'publisher',
        now
    })

    const published = await store.publish({
        id,
        expectedStatus: 'draft',
        expectedVersion: 1,
        document: config,
        documentHash: await documentHash(config),
        schemaVersion: SCHEMA_VERSION,
        changeSummary: summarizeChanges(diffConfig({}, config), undefined, config),
        projections: projectConfig(config),
        project: config.project,
        publishedBy: 'reviewer',
        now
    })

    if (!published.published) throw new Error(`not published: ${published.reason}`)

    return id
}

export async function readyRelease({ store, ids, now, orgId, projectId }: Fixture, revisionId: string) {
    const version = parseVersion('v1.2.0', { scheme: 'semver' }) as ReleaseVersion
    const id = ids.next()

    await store.createRelease(
        {
            id,
            orgId,
            projectId,
            releaseTypeId: 'web',
            tag: 'v1.2.0',
            version,
            versionSort: versionSortKey(version, now),
            commitSha: null,
            ref: null,
            url: null,
            status: 'ready',
            source: 'api',
            fields: {},
            revision: 1,
            configRevisionId: revisionId,
            announcedBy: 'token:ci',
            readyAt: now,
            createdAt: now
        },
        { events: [], jobs: [] }
    )

    return id
}
