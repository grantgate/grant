// SPDX-License-Identifier: Apache-2.0
// A published project with two release types for the older release route's tests: `web` by semver tags with
// a required image, `mobile` by name, waiting for its runtime version, which its field reads from a path.
// `web` also reads what every announcement says, and has a number whose default never fits.

import {
    diffConfig,
    documentHash,
    parseConfig,
    projectConfig,
    SCHEMA_VERSION,
    summarizeChanges
} from '@grantgate/config-model'
import type { IdGenerator } from '@grantgate/core'
import type { Store } from '@grantgate/db'

const releaseTypes = [
    {
        id: 'web',
        name: 'Web',
        detection: { sources: [{ kind: 'api' }] },
        matching: { tagPattern: { value: 'v*' } },
        fields: [
            { key: 'image', label: 'Image', type: 'image_ref', required: true },
            { key: 'link', label: 'Link', type: 'url', from: 'url' },
            { key: 'sha', label: 'SHA', type: 'text', from: 'commit' },
            { key: 'named', label: 'Named', type: 'text', from: 'tag' },
            { key: 'state', label: 'State', type: 'text', from: 'status' },
            { key: 'build', label: 'Build', type: 'number', default: '{{ release.tag }}' }
        ]
    },
    {
        id: 'mobile',
        name: 'Mobile',
        detection: { sources: [{ kind: 'api' }] },
        matching: { tagPattern: { value: 'mobile-*' } },
        version: { scheme: 'none' },
        lifecycle: { readyOn: 'fields_complete' },
        fields: [{ key: 'runtime', label: 'Runtime', type: 'text', required: true, from: 'expo.runtime' }]
    }
]

/** A type that takes releases made by hand, and none from the API. */
export const byHand = [
    {
        id: 'hand',
        name: 'By hand',
        detection: { sources: [{ kind: 'manual' }] },
        matching: { tagPattern: { value: 'v*' } }
    }
]

export async function publishConfig(
    {
        store,
        ids,
        now,
        orgId,
        projectId
    }: {
        store: Store
        ids: IdGenerator
        now: Date
        orgId: string
        projectId: string
    },
    {
        slug = 'web',
        types = releaseTypes,
        environments = [{ id: 'production', name: 'Production' }],
        actions = []
    }: { slug?: string; types?: object[]; environments?: object[]; actions?: object[] } = {}
) {
    const { config, issues } = parseConfig({
        schemaVersion: SCHEMA_VERSION,
        project: { slug, name: slug },
        environments,
        releaseTypes: types,
        actions,
        rules: []
    })

    if (!config) throw new Error(JSON.stringify(issues))

    const id = ids.next()

    await store.openDraft({
        id,
        orgId,
        projectId,
        baseRevisionId: null,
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
}
