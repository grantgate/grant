// SPDX-License-Identifier: Apache-2.0
// A release made up to try an action against: judged as an announcement is, and kept nowhere.

import { parseConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { NO_ID, type Sample, sampleRelease } from './dry-run-sample.ts'

const now = new Date('2026-12-07T08:00:00Z')

const { config, issues } = parseConfig({
    schemaVersion: SCHEMA_VERSION,
    project: { slug: 'web', name: 'Web' },
    environments: [{ id: 'staging', name: 'Staging' }],
    releaseTypes: [
        {
            id: 'mobile',
            name: 'Mobile',
            // Taken from CI alone, from one branch: a sample is asked for neither.
            detection: { sources: [{ kind: 'ci_run', source: 'app', workflow: 'build.yml' }] },
            matching: { tagPattern: { value: 'm*' }, branches: ['main'] },
            version: { scheme: 'none' },
            fields: [{ key: 'build', label: 'Build', type: 'number', from: 'app.build', required: true }]
        }
    ]
})

const made = (sample: Sample) =>
    sampleRelease(sample, {
        orgId: 'org',
        projectId: 'project',
        revisionId: 'revision',
        releaseTypes: config?.releaseTypes ?? [],
        actor: 'user:u1',
        clock: { now: () => now }
    })

describe('a sample release', () => {
    it('takes its fields by key, wherever a build would have them, and has no id of its own', async () => {
        expect(
            issues
                .filter((issue) => issue.severity === 'error')
                .map((issue) => `${issue.path} ${issue.message}`)
        ).toEqual([])
        expect(await made({ tag: 'm1', fields: { build: '42' }, commit: 'ABCDEF1' })).toMatchObject({
            ok: true,
            release: {
                id: NO_ID,
                releaseTypeId: 'mobile',
                tag: 'm1',
                status: 'ready',
                fields: { build: 42 },
                commitSha: 'abcdef1',
                source: 'api',
                revision: 1,
                ref: null
            }
        })
    })

    it.each([
        [{ tag: 'web-1', fields: { build: 1 } }, 'release.no_matching_type'],
        [{ tag: 'm1' }, 'release.missing_fields'],
        [{ tag: 'm1', fields: { build: 'many' } }, 'release.invalid_fields'],
        [{ tag: ' m1', fields: { build: 1 } }, 'release.invalid_tag']
    ])('is refused as %j would be announced', async (sample, code) => {
        expect(await made(sample)).toMatchObject({ ok: false, error: { code } })
    })
})
