// SPDX-License-Identifier: Apache-2.0
// Release ingest (.plan/09 §7.1) and re-announce semantics (.plan/10 §14), against an in-memory repository.

import { describe, expect, it } from 'vitest'
import { type AnnounceInput, announceRelease, MAX_ANNOUNCE_ATTEMPTS } from './announce.ts'
import type { ReleaseRecord } from './ports.ts'
import { memoryReleases, releaseType } from './releases.fixtures.ts'

const ids = () => {
    let next = 0

    return { next: () => `0193d1f2-0000-7000-8000-${(++next).toString().padStart(12, '0')}` }
}
const clock = { now: () => new Date('2026-12-08T10:00:00Z') }

const mobile = releaseType('mobile', {
    pattern: 'mobile-v*',
    fields: [
        {
            key: 'artifact',
            label: 'Artifact',
            type: 'text',
            required: true,
            default: null,
            showOnCard: true,
            showOnList: false
        }
    ]
})

function setup() {
    const releases = memoryReleases()
    const ports = { releases, clock, ids: ids() }
    const input = (overrides: Partial<AnnounceInput> = {}): AnnounceInput => ({
        orgId: 'org-1',
        projectId: 'project-1',
        configRevisionId: 'revision-1',
        releaseTypes: [mobile],
        source: 'api',
        tag: 'mobile-v1.4.2',
        commitSha: '9f2c1ab4e',
        payload: { fields: { artifact: 'app.aab' } },
        actor: 'token:ci',
        ...overrides
    })

    return {
        releases,
        ports,
        input,
        announce: (overrides?: Partial<AnnounceInput>) => announceRelease(ports, input(overrides))
    }
}

const jobTypes = (write: { jobs: readonly { type: string }[] }) => write.jobs.map((job) => job.type)

describe('a first announce', () => {
    it('creates a ready release with its version, fields, card and enrich (US-035)', async () => {
        const s = setup()
        const result = await s.announce()

        expect(result).toMatchObject({
            ok: true,
            outcome: 'created',
            release: {
                releaseTypeId: 'mobile',
                tag: 'mobile-v1.4.2',
                status: 'ready',
                revision: 1,
                version: { raw: '1.4.2', major: 1, minor: 4, patch: 2 },
                versionSort: 's:0000000001.0000000004.0000000002~',
                fields: { artifact: 'app.aab' },
                readyAt: clock.now(),
                announcedBy: 'token:ci'
            }
        })
        expect(s.releases.writes[0]?.write).toMatchObject({
            events: [{ type: 'announced', actor: 'token:ci' }],
            supersede: true
        })
        expect(jobTypes(s.releases.writes[0]?.write ?? { jobs: [] })).toEqual([
            'notify.card',
            'release.enrich'
        ])
        expect(s.releases.writes[0]?.write.jobs[0]).toMatchObject({
            payload: { event: 'release.ready', revision: 1 },
            dedupeKey: expect.stringContaining('notify.card:release:'),
            onDuplicate: 'skip'
        })
    })

    it('records a failed build as failed, with the failure card and no enrich (US-038)', async () => {
        const s = setup()
        const result = await s.announce({ status: 'failed' })

        expect(result).toMatchObject({ ok: true, release: { status: 'failed', readyAt: null } })
        expect(s.releases.writes[0]?.write.events[0]?.type).toBe('failed')
        expect(s.releases.writes[0]?.write.supersede).toBe(false)
        expect(s.releases.writes[0]?.write.jobs).toEqual([
            expect.objectContaining({
                type: 'notify.card',
                payload: expect.objectContaining({ event: 'release.failed' })
            })
        ])
    })

    it('waits as building for missing required fields when the type is ready on complete fields', async () => {
        const s = setup()
        const result = await s.announce({
            payload: {},
            releaseTypes: [{ ...mobile, lifecycle: { ...mobile.lifecycle, readyOn: 'fields_complete' } }]
        })

        expect(result).toMatchObject({ ok: true, release: { status: 'building' } })
        // No card for a building release (10 §13).
        expect(jobTypes(s.releases.writes[0]?.write ?? { jobs: [] })).toEqual(['release.enrich'])
    })

    it('records a failed build even when its required fields are missing', async () => {
        expect(await setup().announce({ status: 'failed', payload: {} })).toMatchObject({
            ok: true,
            release: { status: 'failed', fields: {} }
        })
    })

    it('refuses missing required fields when the type is ready on announce, naming them', async () => {
        expect(await setup().announce({ payload: {} })).toEqual({
            ok: false,
            error: expect.objectContaining({
                code: 'release.missing_fields',
                status: 422,
                details: { missing: ['artifact'] }
            })
        })
    })

    it.each([
        [{ tag: 'desktop-v1.0.0' }, 'release.no_matching_type', /mobile-v\*/],
        [{ commitSha: 'not-a-sha' }, 'release.invalid_commit', /commit/],
        [{ url: 'http://ci.example.com/1' }, 'release.invalid_url', /https/],
        [{ payload: { fields: { artifact: { a: 1 } } } }, 'release.invalid_fields', /Artifact must be text/]
    ] as const)('refuses %o with %s and what to fix', async (overrides, code, text) => {
        const s = setup()
        const result = await s.announce(overrides as Partial<AnnounceInput>)

        expect(result).toMatchObject({ ok: false, error: { code, status: 422 } })
        expect(JSON.stringify(result)).toMatch(text)
        expect(s.releases.writes).toEqual([])
    })
})

describe('a re-announce (10 §14)', () => {
    it('changes nothing when the tag, commit, fields and status are the same (US-035 idempotent)', async () => {
        const s = setup()

        await s.announce()
        const again = await s.announce()

        expect(again).toMatchObject({ ok: true, outcome: 'unchanged', release: { revision: 1 } })
        expect(s.releases.writes).toHaveLength(1)
    })

    it('moves the status alone, with a card and no new revision or enrich', async () => {
        const s = setup()

        await s.announce()
        const failed = await s.announce({ status: 'failed' })

        expect(failed).toMatchObject({
            ok: true,
            outcome: 'status_changed',
            release: { status: 'failed', revision: 1 }
        })
        expect(s.releases.writes[1]).toMatchObject({
            update: { expected: { revision: 1, status: 'ready' }, expireOpenRuns: false },
            write: { events: [{ type: 'failed', payload: { from: 'ready', to: 'failed' } }] }
        })
        expect(jobTypes(s.releases.writes[1]?.write ?? { jobs: [] })).toEqual(['notify.card'])
    })

    it('makes a building release ready with a card, and enriches the commit only once', async () => {
        const s = setup()

        await s.announce({ status: 'building' })
        expect(await s.announce()).toMatchObject({
            outcome: 'status_changed',
            release: { status: 'ready', readyAt: clock.now() }
        })
        expect(s.releases.writes[1]?.write.supersede).toBe(true)
        expect(jobTypes(s.releases.writes[1]?.write ?? { jobs: [] })).toEqual(['notify.card'])
    })

    it('makes a new revision for a new commit, expiring runs that had not started', async () => {
        const s = setup()

        await s.announce()
        const result = await s.announce({ commitSha: 'abcdef1234' })

        expect(result).toMatchObject({
            ok: true,
            outcome: 'reannounced',
            release: { revision: 2, commitSha: 'abcdef1234', enrichedAt: null, status: 'ready' }
        })
        expect(s.releases.writes[1]).toMatchObject({
            update: { expireOpenRuns: true, set: { revision: 2 } },
            write: {
                events: [{ type: 'reannounced', payload: { revision: 2, previousCommitSha: '9f2c1ab4e' } }]
            }
        })
        expect(jobTypes(s.releases.writes[1]?.write ?? { jobs: [] })).toEqual([
            'notify.card',
            'release.enrich'
        ])
    })

    it('treats changed fields like a new commit', async () => {
        const s = setup()

        await s.announce()
        expect(await s.announce({ payload: { fields: { artifact: 'app-2.aab' } } })).toMatchObject({
            outcome: 'reannounced',
            release: { revision: 2, fields: { artifact: 'app-2.aab' } }
        })
    })

    it('refuses a different commit when the type does not take re-announcements', async () => {
        const s = setup()
        const strict = { ...mobile, lifecycle: { ...mobile.lifecycle, reannounce: 'reject' as const } }

        await s.announce({ releaseTypes: [strict] })
        expect(await s.announce({ releaseTypes: [strict], commitSha: 'abcdef1234' })).toMatchObject({
            ok: false,
            error: { code: 'release.reannounce_rejected', status: 409 }
        })
        // The same content is still fine.
        expect(await s.announce({ releaseTypes: [strict] })).toMatchObject({ ok: true, outcome: 'unchanged' })
    })

    it('refuses a withdrawn release', async () => {
        const s = setup()

        await s.announce()
        ;(s.releases.releases[0] as ReleaseRecord).status = 'withdrawn'
        expect(await s.announce({ commitSha: 'abcdef1234' })).toMatchObject({
            ok: false,
            error: { code: 'release.withdrawn', status: 409 }
        })
    })
})

describe('races', () => {
    it('decides again against a release another announce created first', async () => {
        const s = setup()
        const first = await setup().announce()

        s.releases.raceNextCreate((first as { release: ReleaseRecord }).release)
        expect(await s.announce()).toMatchObject({ ok: true, outcome: 'unchanged' })
    })

    it('reads again after losing an update, and gives up with a retry hint after enough losses', async () => {
        const s = setup()

        await s.announce()
        s.releases.loseNextUpdates(2)
        expect(await s.announce({ commitSha: 'abcdef1234' })).toMatchObject({
            ok: true,
            outcome: 'reannounced'
        })

        s.releases.loseNextUpdates(MAX_ANNOUNCE_ATTEMPTS)
        expect(await s.announce({ commitSha: '1234abcdef' })).toMatchObject({
            ok: false,
            error: { code: 'release.contended', status: 503, hint: expect.stringContaining('Retry') }
        })
    })
})
