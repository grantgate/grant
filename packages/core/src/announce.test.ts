// SPDX-License-Identifier: Apache-2.0
// Release ingest (.plan/09 §7.1) and re-announce semantics (.plan/10 §14), against an in-memory repository.

import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import {
    type AnnounceInput,
    announceRelease,
    MAX_ANNOUNCE_ATTEMPTS,
    matchTag,
    matchTagByType,
    newCardJobKey
} from './announce.ts'
import type { ReleaseRecord, ReleaseWrite } from './ports.ts'
import { keptChanges } from './release-changes.ts'
import { memoryReleases, releaseType } from './releases.fixtures.ts'

const ids = () => {
    let next = 0

    return { next: () => `0193d1f2-0000-7000-8000-${(++next).toString().padStart(12, '0')}` }
}
const clock = { now: () => new Date('2026-12-08T10:00:00Z') }

const artifact = {
    key: 'artifact',
    label: 'Artifact',
    type: 'text',
    required: true,
    default: null,
    showOnCard: true,
    showOnList: false
} as const
const mobile = releaseType('mobile', { pattern: 'mobile-v*', fields: [artifact] })
const lifecycle = (changes: Partial<typeof mobile.lifecycle>) => ({
    ...mobile,
    lifecycle: { ...mobile.lifecycle, ...changes }
})

function setup() {
    const releases = memoryReleases()
    const ports = { releases, clock, ids: ids() }
    const input = (overrides: Partial<AnnounceInput> = {}): AnnounceInput => ({
        orgId: 'org-1',
        projectId: 'project-1',
        configRevisionId: 'revision-1',
        releaseTypes: [mobile],
        source: { kind: 'api' },
        tag: 'mobile-v1.4.2',
        commitSha: '9f2c1ab4e',
        payload: { fields: { artifact: 'app.aab' } },
        actor: 'token:ci',
        ...overrides
    })
    const write = (index: number) => releases.writes[index]?.write as ReleaseWrite

    return {
        releases,
        input,
        write,
        jobs: (index: number) => write(index).jobs.map((job) => job.type),
        /** The stored release, to set up a state such as superseded or enriched. */
        stored: () => releases.releases[0] as ReleaseRecord,
        announce: (overrides?: Partial<AnnounceInput>) => announceRelease(ports, input(overrides))
    }
}

describe('the release type a tag would get', () => {
    const releaseTypes = [mobile]
    const read = (overrides: Partial<Parameters<typeof matchTag>[0]> = {}) =>
        matchTag({ releaseTypes, source: { kind: 'api' }, tag: 'mobile-v1.4.2', ...overrides })

    it('gives the type and the version an announcement of the tag would store', async () => {
        const s = setup()
        await s.announce()

        expect(read()).toMatchObject({ ok: true, type: { id: 'mobile' }, version: s.stored().version })
    })

    it('refuses what an announcement refuses, in the same words', async () => {
        const announced = await setup().announce({ tag: 'desktop-v1.0.0' })

        expect(read({ tag: 'desktop-v1.0.0' })).toEqual({
            ok: false,
            error: announced.ok ? undefined : announced.error
        })
    })
})

describe('the same, a release type at a time', () => {
    const types = [
        releaseType('mobile', { pattern: 'mobile-v*' }),
        releaseType('every', { pattern: '*-v*', branches: ['main'] }),
        releaseType('web', { pattern: 'web-v*', branches: ['release/*'] }),
        releaseType('plain', { pattern: 'plain-*' }),
        {
            ...releaseType('hand', { pattern: '*' }),
            detection: { sources: [{ kind: 'manual' as const, conclusion: ['success' as const] }] }
        }
    ]
    const broken = [...types, releaseType('bad', { syntax: 'regex', pattern: 'x(' })]

    it.each<[string, Partial<Parameters<typeof matchTag>[0]>]>([
        ['one type takes the tag', { tag: 'web-v1.0.0', ref: 'refs/heads/release/1' }],
        ['two take it', { tag: 'mobile-v1.0.0' }],
        ['the branch leaves one of two', { tag: 'mobile-v1.0.0', ref: 'refs/heads/dev' }],
        ['no branch of those that match', { tag: 'web-v1.0.0', ref: 'refs/heads/dev' }],
        ['no version in it', { tag: 'plain-thing' }],
        ['no pattern matches', { tag: 'nothing' }],
        ['no type takes the source', { tag: 'mobile-v1.0.0', source: { kind: 'scm_tag' } }],
        ['only a manual type does', { tag: '1.2.3', source: { kind: 'manual' } }],
        ['a named type', { tag: 'mobile-v1.0.0', typeId: 'mobile' }],
        ['a named type that does not take it', { tag: 'nothing', typeId: 'web' }],
        ['a type there is not', { tag: 'mobile-v1.0.0', typeId: 'desktop' }],
        ['a tag with a control character', { tag: 'v\u0001' }],
        ['a ref that cannot be kept', { tag: 'mobile-v1.0.0', ref: 'x\u0000' }],
        ['a type that cannot be read', { releaseTypes: broken, tag: 'mobile-v1.0.0' }],
        ['there is no type', { releaseTypes: [], tag: 'mobile-v1.0.0' }],
        ['there is no type and the tag is not one', { releaseTypes: [], tag: ' v1' }]
    ])('answers as matchTag does when %s', async (_name, asked) => {
        const input = { releaseTypes: types, source: { kind: 'api' as const }, tag: '', ...asked }

        const { taken, each } = await matchTagByType(input, async () => {})

        expect(taken).toEqual(matchTag(input))
        expect(each).toEqual(
            input.releaseTypes.map(({ id }) => ({ id, match: matchTag({ ...input, typeId: id }) }))
        )
    })

    it('lets the caller run something before each type, which can stop it', async () => {
        let paced = 0
        const input = { releaseTypes: types, source: { kind: 'api' as const }, tag: 'mobile-v1.0.0' }

        await matchTagByType(input, async () => {
            paced += 1
        })

        expect(paced).toBe(types.length)
        await expect(
            matchTagByType(input, async () => {
                throw new Error('out of time')
            })
        ).rejects.toThrow('out of time')
    })
})

describe('a first announce', () => {
    it('creates a ready release with its version, fields and card (US-035)', async () => {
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
        expect(s.write(0)).toMatchObject({
            events: [{ type: 'announced', actor: 'token:ci' }],
            supersede: true
        })
        expect(s.jobs(0)).toEqual(['notify.card'])
        // The card job reads the release when it runs; it carries no state that could go stale.
        expect(s.write(0).jobs[0]).toEqual({
            id: expect.any(String),
            orgId: 'org-1',
            type: 'notify.card',
            payload: { releaseId: (result as { release: ReleaseRecord }).release.id },
            runAt: clock.now()
        })
    })

    it('tells the card job to post a new card when the announce asks for one', async () => {
        const s = setup()

        await s.announce({ newCard: true })
        await s.announce({ newCard: true, url: 'https://ci.example.com/1' })

        for (const write of [0, 1]) {
            const [card] = s.write(write).jobs
            expect(card?.payload).toEqual({ releaseId: s.stored().id, newCard: true })
            // By which the release's other card jobs find it on its way.
            expect(card?.dedupeKey).toBe(newCardJobKey(s.stored().id, card?.id as string))
        }

        expect(s.jobs(0)).toEqual(['notify.card'])
    })

    it('stores the commit SHA in lowercase', async () => {
        expect(await setup().announce({ commitSha: '9F2C1AB4E' })).toMatchObject({
            release: { commitSha: '9f2c1ab4e' }
        })
    })

    it('records a failed build as failed, with the failure card (US-038)', async () => {
        const s = setup()

        expect(await s.announce({ status: 'failed' })).toMatchObject({
            ok: true,
            release: { status: 'failed', readyAt: null }
        })
        expect(s.write(0)).toMatchObject({ events: [{ type: 'failed' }], supersede: false })
        expect(s.jobs(0)).toEqual(['notify.card'])
    })

    it('records a failed build even when its required fields are missing', async () => {
        expect(await setup().announce({ status: 'failed', payload: {} })).toMatchObject({
            ok: true,
            release: { status: 'failed', fields: {} }
        })
    })

    it('waits as building for missing required fields when the type is ready on complete fields', async () => {
        const s = setup()

        expect(
            await s.announce({ payload: {}, releaseTypes: [lifecycle({ readyOn: 'fields_complete' })] })
        ).toMatchObject({ ok: true, release: { status: 'building' } })
        // No card for a building release (10 §13).
        expect(s.jobs(0)).toEqual([])
    })

    it('says which required fields keep a release building', async () => {
        expect(
            await setup().announce({ payload: {}, releaseTypes: [lifecycle({ readyOn: 'fields_complete' })] })
        ).toMatchObject({
            release: { status: 'building' },
            warnings: [{ field: 'artifact', message: expect.stringContaining('stays building') }]
        })
    })

    it('adds a link to a ready release even when the type has required a new field since', async () => {
        const s = setup()

        await s.announce()
        const stricter = releaseType('mobile', {
            pattern: 'mobile-v*',
            fields: [artifact, { ...artifact, key: 'size', label: 'Size' }]
        })

        expect(await s.announce({ releaseTypes: [stricter], url: 'https://ci.example.com/1' })).toMatchObject(
            {
                outcome: 'updated',
                release: { status: 'ready', url: 'https://ci.example.com/1' }
            }
        )
        // A new build still needs it, whether its commit or a field the payload changes makes it new.
        expect(await s.announce({ releaseTypes: [stricter], commitSha: 'abcdef1234' })).toMatchObject({
            ok: false,
            error: { code: 'release.missing_fields', details: { missing: ['size'] } }
        })
        expect(
            await s.announce({ releaseTypes: [stricter], payload: { fields: { artifact: 'app-2.aab' } } })
        ).toMatchObject({ ok: false, error: { code: 'release.missing_fields' } })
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
        [
            { tag: 'desktop-v1.0.0', typeId: 'mobile' },
            'release.no_matching_type',
            /does not match the tag pattern of release type mobile/
        ],
        [{ tag: 'mobile-v1.0.0\u0000' }, 'release.invalid_tag', /control characters/],
        [{ typeId: 'mobil' }, 'release.unknown_type', /no release type mobil/],
        [{ source: { kind: 'manual' } }, 'release.source_not_accepted', /detection sources/],
        [{ commitSha: 'not-a-sha' }, 'release.invalid_commit', /commit/],
        [{ url: 'http://ci.example.com/1' }, 'release.invalid_url', /https/],
        [{ url: 'https://ci.example.com/\u0000' }, 'release.invalid_url', /https/],
        [{ ref: 'refs/heads/\u0000' }, 'release.invalid_ref', /control characters/],
        [{ payload: { fields: { artifact: { a: 1 } } } }, 'release.invalid_fields', /Artifact must be text/],
        [{ payload: { fields: { artifact: 'a\u0000b' } } }, 'release.invalid_fields', /control characters/],
        [
            { releaseTypes: [releaseType('mobile', { syntax: 'regex', pattern: 'mobile-(' })] },
            'release.invalid_pattern',
            /tag pattern of release type mobile cannot be used.*Fix the tag pattern in the release type settings/
        ],
        [
            { ref: 'refs/heads/feature/x', releaseTypes: [releaseType('mobile', { branches: ['main'] })] },
            'release.branch_not_allowed',
            /built from feature\/x.*Build it from main/
        ],
        [
            { ref: 'refs/heads/main', releaseTypes: [releaseType('mobile', { branches: ['[main'] })] },
            'release.invalid_pattern',
            /branches of release type mobile cannot be used.*Fix the branches in the release type settings/
        ]
    ] as const)('refuses %o with %s and what to fix', async (overrides, code, text) => {
        const s = setup()
        const result = await s.announce(overrides as Partial<AnnounceInput>)

        expect(result).toMatchObject({ ok: false, error: { code, status: 422 } })
        expect(JSON.stringify(result)).toMatch(text)
        expect(s.releases.writes).toEqual([])
    })

    it('names which part of a type cannot be used, and the engine’s sentence of why', async () => {
        const types = [releaseType('mobile', { syntax: 'regex', pattern: 'mobile-(' })]
        const result = await setup().announce({ releaseTypes: types })
        if (result.ok) throw new Error('The announcement was taken.')

        expect(result.error.words).toEqual({
            message: [
                { id: 'release.unusable_part', params: { part: 'tag', type: 'mobile' } },
                { id: 'EXP-130.regex_reason', params: { pattern: 'mobile-(', reason: 'missing closing )' } }
            ],
            hint: [{ id: 'release.invalid_pattern_fix' }]
        })
        // The details are as they were: what names the sentences is beside the message only.
        expect(result.error.details).toEqual({
            types: [{ type: 'mobile', part: 'tag pattern', message: expect.stringContaining('RE2') }]
        })
    })

    // An announcement says `api` and a release made by hand says `manual`, with no repository or workflow.
    it.each([
        ['api', { source: 'web' }],
        ['api', { workflow: 'build.yml' }],
        ['manual', { source: 'web' }],
        ['manual', { workflow: 'build.yml' }]
    ] as const)('takes no release from a `%s` source that has %o, type named or not', async (kind, extra) => {
        const typeWith = (also: object) =>
            releaseType('mobile', { detection: { sources: [{ kind, conclusion: ['success'], ...also }] } })
        const s = setup()

        for (const typeId of [undefined, 'mobile']) {
            const result = await s.announce({ releaseTypes: [typeWith(extra)], source: { kind }, typeId })

            expect(result).toMatchObject({ ok: false, error: { code: 'release.source_not_accepted' } })
        }
        expect(s.releases.writes).toEqual([])
        // It is that field which stops it: without it the same source takes the release.
        expect(await s.announce({ releaseTypes: [typeWith({})], source: { kind } })).toMatchObject({
            ok: true
        })
    })

    const addPlain = (kind: string) =>
        `add the source \`${kind}\`, with no \`source\` or \`workflow\`, to a release type's detection sources.`

    it.each([
        [
            'to take the repository off an `api` source',
            { kind: 'api' },
            [{ kind: 'api', source: 'web' }],
            'Remove `source` from the `api` source of release type mobile, and publish: an announcement names no repository or workflow.'
        ],
        [
            'to take both off a `manual` source, whatever else the type takes',
            { kind: 'manual' },
            [{ kind: 'manual', source: 'web', workflow: 'build.yml' }, { kind: 'api' }],
            'Remove `source` and `workflow` from the `manual` source of release type mobile, and publish: a release made by hand names no repository or workflow.'
        ],
        [
            'only what can be sent',
            { kind: 'api' },
            [{ kind: 'manual' }, { kind: 'ci_run', source: 'web', workflow: 'build.yml' }],
            `They take: mobile from manual. Send from one of these, or ${addPlain('api')}`
        ],
        [
            'what to add where nothing listed can be sent',
            { kind: 'api' },
            [
                { kind: 'manual', source: 'web' },
                { kind: 'scm_tag', source: 'web' }
            ],
            `A${addPlain('api').slice(1)}`
        ],
        [
            'a build no source that can never match',
            { kind: 'ci_run', source: 'web', workflow: 'release.yml' },
            [
                { kind: 'api', source: 'web' },
                { kind: 'ci_run', source: 'web', workflow: 'build.yml' }
            ],
            "Grant does not detect releases from ci_run yet: add the source `api`, with no `source` or `workflow`, to a release type's detection sources to announce them, or `manual` to create them by hand."
        ],
        [
            'of a build that nothing sends what adding it would come to',
            { kind: 'scm_tag', source: 'web' },
            [{ kind: 'api', source: 'web' }],
            "Grant does not detect releases from scm_tag yet: add the source `api`, with no `source` or `workflow`, to a release type's detection sources to announce them, or `manual` to create them by hand."
        ],
        [
            'of a build that nothing sends what the types do take',
            { kind: 'scm_release', source: 'web' },
            [{ kind: 'manual' }, { kind: 'api' }, { kind: 'ci_run', source: 'web', workflow: 'build.yml' }],
            'They take: mobile from manual or api. Grant does not detect releases from scm_release yet: announce them through `api`, or create them by hand.'
        ],
        [
            'of a build where only a person can create the release',
            { kind: 'ci_run', source: 'web', workflow: 'build.yml' },
            [{ kind: 'manual' }],
            'They take: mobile from manual. Grant does not detect releases from ci_run yet: create them by hand.'
        ]
    ] as const)('tells a refused sender %s', async (_, source, sources, hint) => {
        const type = releaseType('mobile', {
            detection: { sources: sources.map((each) => ({ ...each, conclusion: ['success' as const] })) }
        })
        const result = await setup().announce({ releaseTypes: [type], source })

        if (result.ok) throw new Error('The announcement was taken.')
        expect(result.error).toMatchObject({ code: 'release.source_not_accepted', hint })
        const person = source.kind === 'api' || source.kind === 'manual'
        expect(untold(result.error)).toEqual(person ? [] : ['no words'])
    })

    it('names the one type whose source to narrow, and what it names there', async () => {
        const type = releaseType('mobile', {
            detection: { sources: [{ kind: 'api', conclusion: ['success'], source: 'web' }] }
        })
        const result = await setup().announce({ releaseTypes: [type] })

        if (result.ok) throw new Error('The announcement was taken.')
        expect(result.error.words).toMatchObject({
            hint: [
                {
                    id: 'release.source_hint.narrowed',
                    params: { fields: ['source'], type: 'mobile', sender: 'api' }
                }
            ]
        })
    })

    it('offers a choice where several types have a source of its kind that names something', async () => {
        const narrowed = (id: string, more: object) =>
            releaseType(id, { detection: { sources: [{ kind: 'api', conclusion: ['success'], ...more }] } })

        const result = await setup().announce({
            releaseTypes: [narrowed('mobile', { source: 'app' }), narrowed('web', { workflow: 'build.yml' })]
        })

        if (result.ok) throw new Error('The announcement was taken.')
        expect(result.error.hint).toBe(
            'From the `api` source of the release type meant to take it, remove what it names: `source` from mobile, or `workflow` from web. Then publish: an announcement names no repository or workflow.'
        )
        expect(untold(result.error)).toEqual([])
        expect(result.error.words).toMatchObject({
            hint: [
                { id: 'release.source_hint.choose', params: { sender: 'api' } },
                { id: 'release.source_hint.choice', params: { fields: ['source'], type: 'mobile' } },
                { id: 'release.source_hint.choice', params: { fields: ['workflow'], type: 'web' } },
                { id: 'release.source_hint.publish', params: { sender: 'api' } }
            ]
        })
    })

    it('names the source it was sent, and details the sources the types take', async () => {
        const ci = releaseType('mobile', {
            detection: {
                sources: [{ kind: 'ci_run', source: 'web', workflow: 'build.yml', conclusion: ['success'] }]
            }
        })
        const result = await setup().announce({
            releaseTypes: [ci],
            source: { kind: 'ci_run', source: 'web', workflow: 'release.yml' }
        })

        expect(result).toMatchObject({
            ok: false,
            error: {
                code: 'release.source_not_accepted',
                message:
                    'No release type in this project takes releases from ci_run from repository web, workflow release.yml.',
                hint: expect.stringContaining('Grant does not detect releases from ci_run yet'),
                details: {
                    types: [
                        {
                            type: 'mobile',
                            sources: [{ kind: 'ci_run', source: 'web', workflow: 'build.yml' }]
                        }
                    ]
                }
            }
        })
    })

    it('takes a build from the right branch, and a tag ref without a branch', async () => {
        const main = [releaseType('mobile', { branches: ['main'] })]

        expect(await setup().announce({ ref: 'refs/heads/main', releaseTypes: main })).toMatchObject({
            ok: true
        })
        expect(await setup().announce({ ref: 'main', releaseTypes: main })).toMatchObject({ ok: true })
        expect(await setup().announce({ ref: 'refs/tags/mobile-v1.4.2', releaseTypes: main })).toMatchObject({
            ok: true
        })
    })
})

describe('a re-announce of the same build (10 §14)', () => {
    it('changes nothing when the tag, commit, fields and status are the same (US-035 idempotent)', async () => {
        const s = setup()

        await s.announce()
        expect(await s.announce()).toMatchObject({ ok: true, outcome: 'unchanged', release: { revision: 1 } })
        // The same commit written another way, or not sent at all, is the same commit.
        expect(await s.announce({ commitSha: '9F2C1AB' })).toMatchObject({ outcome: 'unchanged' })
        expect(await s.announce({ commitSha: null })).toMatchObject({ outcome: 'unchanged' })
        expect(s.releases.writes).toHaveLength(1)
    })

    it('keeps the full SHA when it arrives after the short one, without a new revision', async () => {
        const s = setup()
        const full = '9f2c1ab4e0000000000000000000000000000000'

        await s.announce({ commitSha: '9f2c1ab' })
        expect(await s.announce({ commitSha: full })).toMatchObject({
            outcome: 'updated',
            release: { commitSha: full, revision: 1 }
        })
        expect(s.write(1).events).toEqual([
            expect.objectContaining({ type: 'fields_updated', payload: { changed: ['commitSha'] } })
        ])
        expect(await s.announce({ commitSha: '9f2c1ab' })).toMatchObject({ outcome: 'unchanged' })
    })

    it('takes a build link or ref sent later, and keeps them when a later announce leaves them out', async () => {
        const s = setup()

        await s.announce({ status: 'building' })
        expect(
            await s.announce({ url: 'https://ci.example.com/build/7', ref: 'refs/heads/main' })
        ).toMatchObject({
            outcome: 'status_changed',
            release: { status: 'ready', url: 'https://ci.example.com/build/7', ref: 'refs/heads/main' }
        })
        expect(await s.announce()).toMatchObject({
            outcome: 'unchanged',
            release: { url: 'https://ci.example.com/build/7' }
        })
    })

    it('moves the status alone, with a card, no new revision, and the superseded releases restored', async () => {
        const s = setup()

        await s.announce()
        expect(await s.announce({ status: 'failed' })).toMatchObject({
            ok: true,
            outcome: 'status_changed',
            release: { status: 'failed', revision: 1 }
        })
        expect(s.releases.writes[1]).toMatchObject({
            // A failed build ends the runs still waiting for it.
            update: { expected: { rowVersion: 1 }, expireOpenRuns: 'release_failed' },
            write: {
                events: [{ type: 'failed', payload: { from: 'ready', to: 'failed' } }],
                supersede: false,
                restore: true
            }
        })
        expect(s.jobs(1)).toEqual(['notify.card'])
    })

    it('makes a building release ready with a card', async () => {
        const s = setup()

        await s.announce({ status: 'building' })
        expect(await s.announce()).toMatchObject({
            outcome: 'status_changed',
            release: { status: 'ready', readyAt: clock.now() }
        })
        expect(s.write(1)).toMatchObject({ supersede: true, restore: false })
        expect(s.jobs(1)).toEqual(['notify.card'])

        await s.announce({ status: 'failed' })
        await s.announce()
        expect(s.jobs(3)).toEqual(['notify.card'])
    })

    it('makes a build first announced as failed ready, with its card', async () => {
        const s = setup()

        await s.announce({ status: 'failed' })
        expect(await s.announce()).toMatchObject({ outcome: 'status_changed', release: { status: 'ready' } })
        expect(s.jobs(1)).toEqual(['notify.card'])
    })

    it('fills the fields of a building release in place, even when the type rejects re-announcements', async () => {
        const s = setup()
        const strict = [lifecycle({ readyOn: 'fields_complete', reannounce: 'reject' })]

        await s.announce({ payload: {}, releaseTypes: strict })
        expect(await s.announce({ releaseTypes: strict })).toMatchObject({
            ok: true,
            outcome: 'status_changed',
            release: { status: 'ready', revision: 1, fields: { artifact: 'app.aab' } }
        })
        expect(s.releases.writes[1]).toMatchObject({
            update: { expireOpenRuns: undefined },
            write: {
                events: [
                    { type: 'announced', payload: { from: 'building', to: 'ready' } },
                    { type: 'fields_updated', payload: { changed: ['fields'] } }
                ]
            }
        })
    })
})

describe('a default made of the version', () => {
    const parts = releaseType('mobile', {
        pattern: 'mobile-v*',
        fields: [
            {
                ...artifact,
                key: 'channel',
                label: 'Channel',
                required: false,
                default: "{{ release.version.prerelease | default('stable') }}"
            },
            {
                ...artifact,
                key: 'build',
                label: 'Build',
                required: false,
                default: '{{ release.version.build }}'
            }
        ]
    })

    it('is nothing, or what a filter gives, where the tag has no such part', async () => {
        const s = setup()

        // No `build` at all: neither `[]` nor an empty text is stored for a part the tag has none of.
        expect(await s.announce({ releaseTypes: [parts], payload: {} })).toHaveProperty('release.fields', {
            channel: 'stable'
        })
    })

    it('is the part as the tag writes it', async () => {
        const s = setup()

        expect(
            await s.announce({ releaseTypes: [parts], payload: {}, tag: 'mobile-v1.4.2-rc.1+b.5' })
        ).toMatchObject({ release: { fields: { channel: 'rc.1', build: 'b.5' } } })
    })
})

describe('what a same-build announce leaves out', () => {
    const two = releaseType('mobile', {
        pattern: 'mobile-v*',
        fields: [
            { ...artifact, required: false },
            { ...artifact, key: 'size', label: 'Size', type: 'number', required: false },
            { ...artifact, key: 'sha', label: 'SHA', required: false, default: '{{ release.commit.sha }}' },
            { ...artifact, key: 'link', label: 'Link', required: false, default: '{{ release.url }}' }
        ]
    })

    it('keeps the stored fields, so a webhook without fields changes nothing', async () => {
        const s = setup()

        await s.announce({ releaseTypes: [two], url: 'https://ci.example.com/1' })
        expect(
            await s.announce({ releaseTypes: [two], payload: {}, source: { kind: 'api' }, url: null })
        ).toMatchObject({
            outcome: 'unchanged',
            release: {
                revision: 1,
                fields: { artifact: 'app.aab', sha: '9f2c1ab4e', link: 'https://ci.example.com/1' }
            }
        })
        expect(s.releases.writes).toHaveLength(1)
    })

    it('does not turn a full SHA into a new build through a default that uses it', async () => {
        const s = setup()

        await s.announce({ releaseTypes: [two], commitSha: '9f2c1ab' })
        expect(
            await s.announce({ releaseTypes: [two], commitSha: '9f2c1ab4e0000000000000000000000000000000' })
        ).toMatchObject({ outcome: 'updated', release: { revision: 1, fields: { sha: '9f2c1ab' } } })
    })

    it('reads the release against the revision whose fields it now has', async () => {
        const s = setup()

        await s.announce()
        expect(
            await s.announce({
                releaseTypes: [two],
                configRevisionId: 'revision-2',
                url: 'https://ci.example.com/1'
            })
        ).toMatchObject({ outcome: 'updated', release: { configRevisionId: 'revision-2', revision: 1 } })
        expect(s.write(1).events).toEqual([
            expect.objectContaining({ type: 'fields_updated', payload: { changed: ['url', 'fields'] } })
        ])
    })

    it('keeps stored fields the type no longer lists', async () => {
        const s = setup()

        await s.announce()
        s.stored().fields = { ...s.stored().fields, legacy: 'kept' }
        expect(await s.announce()).toMatchObject({
            outcome: 'unchanged',
            release: { fields: { legacy: 'kept' } }
        })
    })

    it('fills a field added to the type since from its default, in place, with the stored link and SHA', async () => {
        const s = setup()
        const full = '9f2c1ab4e0000000000000000000000000000000'

        await s.announce({ commitSha: full, url: 'https://ci.example.com/1' })
        expect(await s.announce({ releaseTypes: [two], commitSha: '9f2c1ab', url: null })).toMatchObject({
            outcome: 'updated',
            release: {
                revision: 1,
                commitSha: full,
                fields: { artifact: 'app.aab', sha: full, link: 'https://ci.example.com/1' }
            }
        })
        expect(s.write(1)).toMatchObject({
            events: [{ type: 'fields_updated', payload: { changed: ['fields'] } }],
            supersede: false
        })
        expect(s.releases.writes[1]?.update?.expireOpenRuns).toBeUndefined()
    })

    it('fills a building release field by field', async () => {
        const s = setup()
        const both = releaseType('mobile', {
            pattern: 'mobile-v*',
            fields: [artifact, { ...artifact, key: 'size', label: 'Size', type: 'number' }],
            lifecycle: { readyOn: 'fields_complete' }
        })

        await s.announce({ releaseTypes: [both], payload: { fields: { artifact: 'app.aab' } } })
        expect(await s.announce({ releaseTypes: [both], payload: { fields: { size: 42 } } })).toMatchObject({
            outcome: 'status_changed',
            release: { status: 'ready', revision: 1, fields: { artifact: 'app.aab', size: 42 } }
        })
    })

    it('does not take a new build’s fields from the old one', async () => {
        const s = setup()

        await s.announce({ releaseTypes: [two] })
        expect(await s.announce({ releaseTypes: [two], commitSha: 'abcdef1234', payload: {} })).toMatchObject(
            { outcome: 'reannounced', release: { fields: { sha: 'abcdef1234' } } }
        )
        expect((s.stored().fields as Record<string, unknown>).artifact).toBeUndefined()
    })
})

describe('status an announce asks for', () => {
    it('records a building release before its required fields exist, then needs them to be ready', async () => {
        const s = setup()

        expect(await s.announce({ status: 'building', payload: {} })).toMatchObject({
            outcome: 'created',
            release: { status: 'building' }
        })
        expect(await s.announce({ payload: {} })).toMatchObject({
            ok: false,
            error: { code: 'release.missing_fields' }
        })
        expect(await s.announce()).toMatchObject({ outcome: 'status_changed', release: { status: 'ready' } })
    })

    it('ignores a late building for a build that is already ready, and says so', async () => {
        const s = setup()

        await s.announce()
        expect(await s.announce({ status: 'building' })).toMatchObject({
            outcome: 'unchanged',
            release: { status: 'ready' },
            warnings: [{ field: 'status', message: expect.stringContaining('building was ignored') }]
        })
        // A new commit that is building is another build: the release goes back to building.
        expect(await s.announce({ status: 'building', commitSha: 'abcdef1234' })).toMatchObject({
            outcome: 'reannounced',
            release: { status: 'building', revision: 2 }
        })
        expect(s.write(1)).toMatchObject({ restore: true, supersede: false })
    })

    it('supersedes when the release becomes ready or is rebuilt, not when a link is added', async () => {
        const s = setup()

        await s.announce()
        await s.announce({ url: 'https://ci.example.com/7' })
        expect(s.write(1)).toMatchObject({ supersede: false, events: [{ type: 'fields_updated' }] })
        await s.announce({ commitSha: 'abcdef1234' })
        expect(s.write(2)).toMatchObject({ supersede: true })
    })
})

describe('late results and cards', () => {
    it('ignores a failure the build reports after the same build was ready, but takes one the caller states', async () => {
        const s = setup()
        const failures = releaseType('mobile', {
            pattern: 'mobile-v*',
            fields: [artifact],
            detection: {
                sources: [
                    { kind: 'ci_run', source: 'gh', workflow: 'ci.yml', conclusion: ['success', 'failure'] }
                ]
            }
        })
        const run = (conclusion: 'success' | 'failure') => ({
            releaseTypes: [failures],
            source: { kind: 'ci_run' as const, source: 'gh', workflow: 'ci.yml', conclusion }
        })

        await s.announce(run('success'))
        expect(await s.announce(run('failure'))).toMatchObject({
            outcome: 'unchanged',
            release: { status: 'ready' }
        })
        expect(await s.announce({ ...run('failure'), status: 'failed' })).toMatchObject({
            outcome: 'status_changed',
            release: { status: 'failed' }
        })
    })

    it('ignores a failure a build reports for another commit once this build is ready, and says so', async () => {
        const s = setup()
        const failures = releaseType('mobile', {
            pattern: 'mobile-v*',
            fields: [artifact],
            detection: { sources: [{ kind: 'api', conclusion: ['success', 'failure'] }] }
        })

        await s.announce({ releaseTypes: [failures], commitSha: 'bbbbbbb1' })
        expect(
            await s.announce({
                releaseTypes: [failures],
                commitSha: 'aaaaaaa1',
                source: { kind: 'api', conclusion: 'failure' }
            })
        ).toMatchObject({
            outcome: 'unchanged',
            release: { status: 'ready', commitSha: 'bbbbbbb1', revision: 1 },
            warnings: [{ field: 'status', message: expect.stringContaining('failed was ignored') }]
        })
        expect(s.releases.writes).toHaveLength(1)
        // Nor while a newer commit is building: an older run's failure does not pull the release back.
        await s.announce({ releaseTypes: [failures], commitSha: 'ccccccc1', status: 'building' })
        expect(
            await s.announce({
                releaseTypes: [failures],
                commitSha: 'bbbbbbb1',
                source: { kind: 'api', conclusion: 'failure' }
            })
        ).toMatchObject({ outcome: 'unchanged', release: { status: 'building', commitSha: 'ccccccc1' } })
        // A stated failure, or a new build starting, still counts.
        expect(
            await s.announce({ releaseTypes: [failures], commitSha: 'aaaaaaa1', status: 'failed' })
        ).toMatchObject({ outcome: 'reannounced', release: { status: 'failed' } })
    })

    it('sets aside a late result whole, fields and links it carries included', async () => {
        const s = setup()
        const failures = releaseType('mobile', {
            pattern: 'mobile-v*',
            fields: [artifact],
            detection: { sources: [{ kind: 'api', conclusion: ['success', 'failure'] }] }
        })

        await s.announce({ releaseTypes: [failures], url: 'https://ci.example.com/attempts/2' })
        expect(
            await s.announce({
                releaseTypes: [failures],
                url: 'https://ci.example.com/attempts/1',
                payload: { fields: { artifact: 'draft.aab' } },
                source: { kind: 'api', conclusion: 'failure' }
            })
        ).toMatchObject({
            outcome: 'unchanged',
            release: { status: 'ready', revision: 1, url: 'https://ci.example.com/attempts/2' },
            warnings: [
                { field: 'status', message: expect.stringContaining('with the fields and links it carries') }
            ]
        })
        expect(
            await s.announce({
                releaseTypes: [failures],
                status: 'building',
                payload: { fields: { artifact: 'draft.aab' } }
            })
        ).toMatchObject({
            outcome: 'unchanged',
            release: { status: 'ready', fields: { artifact: 'app.aab' } }
        })
        expect(s.releases.writes).toHaveLength(1)
    })

    it('reads a pull request or remote ref as no branch a type with branches takes', async () => {
        const main = [releaseType('mobile', { branches: ['main'] })]

        for (const ref of ['refs/pull/42/merge', 'refs/remotes/origin/feature-x']) {
            expect(await setup().announce({ ref, releaseTypes: main })).toMatchObject({
                ok: false,
                error: { code: 'release.branch_not_allowed' }
            })
        }

        expect(await setup().announce({ ref: 'refs/pull/42/merge' })).toMatchObject({ ok: true })
    })

    it('makes a new building revision when a ready announce changes a field and a required one is missing', async () => {
        const s = setup()
        const both = releaseType('mobile', {
            pattern: 'mobile-v*',
            fields: [artifact, { ...artifact, key: 'size', label: 'Size' }],
            lifecycle: { readyOn: 'fields_complete' }
        })

        await s.announce()
        expect(
            await s.announce({ releaseTypes: [both], payload: { fields: { artifact: 'app-2.aab' } } })
        ).toMatchObject({
            outcome: 'reannounced',
            release: { revision: 2, status: 'building', fields: { artifact: 'app-2.aab' } },
            warnings: [{ field: 'size', message: expect.stringContaining('stays building') }]
        })
    })

    it('sets a late result aside even when a field it carries would be refused', async () => {
        const s = setup()
        const sized = releaseType('mobile', {
            pattern: 'mobile-v*',
            fields: [artifact, { ...artifact, key: 'size', label: 'Size', type: 'number', required: false }]
        })

        await s.announce({ releaseTypes: [sized] })
        expect(
            await s.announce({
                releaseTypes: [sized],
                status: 'building',
                payload: { fields: { size: 'abc' } }
            })
        ).toMatchObject({ ok: true, outcome: 'unchanged' })
    })

    it('reads a stored field named constructor as data, not as Object.prototype.constructor', async () => {
        const s = setup()
        const ctor = releaseType('mobile', {
            pattern: 'mobile-v*',
            fields: [artifact, { ...artifact, key: 'constructor', label: 'Constructor', required: false }]
        })

        await s.announce()
        expect(
            await s.announce({
                releaseTypes: [ctor],
                payload: { fields: { artifact: 'app.aab', constructor: 'x' } }
            })
        ).toMatchObject({ ok: true, outcome: 'reannounced', release: { fields: { constructor: 'x' } } })
    })

    it('says where a missing field read from a path goes', async () => {
        const fromBody = releaseType('mobile', { fields: [{ ...artifact, from: 'build.artifact' }] })

        expect(await setup().announce({ releaseTypes: [fromBody], payload: {} })).toMatchObject({
            error: {
                code: 'release.missing_fields',
                hint: expect.stringContaining('artifact at build.artifact in the announce body')
            }
        })
    })

    it('refreshes the card of a ready release that a rebuild sends back to building', async () => {
        const s = setup()

        await s.announce()
        await s.announce({ status: 'building', commitSha: 'abcdef1234' })
        expect(s.jobs(1)).toEqual(['notify.card'])
        expect(s.write(1)).toMatchObject({ restore: true, cardSeed: expect.any(String) })
    })

    it('records a failed rebuild as failed in the log', async () => {
        const s = setup()

        await s.announce()
        await s.announce({ status: 'failed', commitSha: 'abcdef1234' })
        expect(s.write(1).events.map((event) => event.type)).toEqual(['reannounced', 'failed'])
    })

    it('gives the store a seed for the cards of releases it supersedes, and none when it supersedes nothing', async () => {
        const s = setup()

        await s.announce()
        expect(s.write(0).cardSeed).toEqual(expect.stringMatching(/^0193d1f2-/))
        await s.announce({ status: 'building' })
        expect(s.releases.writes).toHaveLength(1)
        await s.announce({ url: 'https://ci.example.com/1' })
        expect(s.write(1).cardSeed).toBeUndefined()
    })
})

describe('run attempts (03 D-03.32)', () => {
    const ci = (attempt?: number, conclusion?: 'success' | 'failure') => ({
        kind: 'ci_run' as const,
        source: 'web',
        workflow: 'build.yml',
        ...(conclusion && { conclusion }),
        ...(attempt !== undefined && { attempt })
    })
    const fromCi = [
        {
            ...mobile,
            detection: { sources: [{ kind: 'ci_run', conclusion: ['success', 'failure'] }] }
        } as typeof mobile
    ]

    async function failedAt(attempt?: number) {
        const s = setup()

        await s.announce({ releaseTypes: fromCi, source: ci(attempt, 'failure') })
        expect(s.stored()).toMatchObject({ status: 'failed', buildAttempt: attempt ?? null })
        return s
    }

    it('sets aside a building event without an attempt for a build that failed', async () => {
        const s = await failedAt(1)

        expect(await s.announce({ releaseTypes: fromCi, source: ci(), status: 'building' })).toMatchObject({
            outcome: 'unchanged',
            release: { status: 'failed' },
            warnings: [
                { field: 'status', message: expect.stringContaining('does not say which run attempt') }
            ]
        })
        expect(s.releases.writes).toHaveLength(1)
    })

    it('sets aside a building of the attempt that already failed', async () => {
        const s = await failedAt(2)

        expect(await s.announce({ releaseTypes: fromCi, source: ci(2), status: 'building' })).toMatchObject({
            outcome: 'unchanged',
            release: { status: 'failed', buildAttempt: 2 }
        })
    })

    it('reopens a failed build on a re-run with a higher attempt, and stores it', async () => {
        const s = await failedAt(1)

        expect(await s.announce({ releaseTypes: fromCi, source: ci(2), status: 'building' })).toMatchObject({
            outcome: 'status_changed',
            release: { status: 'building', buildAttempt: 2 }
        })
        expect(await s.announce({ releaseTypes: fromCi, source: ci(2, 'success') })).toMatchObject({
            release: { status: 'ready', buildAttempt: 2 }
        })
    })

    it('reopens a failed build on a building the caller states, without an attempt', async () => {
        const s = setup()

        await s.announce({ status: 'failed' })
        expect(await s.announce({ status: 'building' })).toMatchObject({
            outcome: 'status_changed',
            release: { status: 'building', buildAttempt: null }
        })
    })

    it('sets aside a result of an earlier attempt, whatever it says', async () => {
        const s = setup()

        await s.announce({ releaseTypes: fromCi, source: ci(2), status: 'building' })
        expect(await s.announce({ releaseTypes: fromCi, source: ci(1, 'failure') })).toMatchObject({
            outcome: 'unchanged',
            release: { status: 'building', buildAttempt: 2 },
            warnings: [{ message: expect.stringContaining('run attempt 1, and the build is at attempt 2') }]
        })
    })

    it('starts the attempt over on another commit', async () => {
        const s = await failedAt(3)

        expect(
            await s.announce({
                releaseTypes: fromCi,
                source: ci(1),
                status: 'building',
                commitSha: 'bbbbbbb1'
            })
        ).toMatchObject({ outcome: 'reannounced', release: { status: 'building', buildAttempt: 1 } })
    })

    it('keeps the attempt of the same commit rebuilt with other fields when none is sent', async () => {
        const s = await failedAt(2)

        expect(
            await s.announce({
                releaseTypes: fromCi,
                source: ci(),
                payload: { fields: { artifact: 'b.aab' } }
            })
        ).toMatchObject({ outcome: 'reannounced', release: { buildAttempt: 2 } })
    })

    it.each([0, -1, 1.5, 2_147_483_648, Number.NaN])('refuses the attempt %s', async (attempt) => {
        expect(await setup().announce({ source: { kind: 'api', attempt } })).toMatchObject({
            ok: false,
            error: { code: 'release.invalid_attempt', status: 422 }
        })
    })
})

describe('races, stale values and other inputs', () => {
    it('merges with a same-build write that landed between its read and its update', async () => {
        const s = setup()
        const both = releaseType('mobile', {
            pattern: 'mobile-v*',
            fields: [
                { ...artifact, key: 'a', label: 'A' },
                { ...artifact, key: 'b', label: 'B' }
            ],
            lifecycle: { readyOn: 'fields_complete' }
        })

        await s.announce({ releaseTypes: [both], payload: {} })
        s.releases.interleave((other) => {
            other.fields = { a: '1' }
        })
        expect(await s.announce({ releaseTypes: [both], payload: { fields: { b: '2' } } })).toMatchObject({
            outcome: 'status_changed',
            release: { status: 'ready', fields: { a: '1', b: '2' } }
        })
    })

    it('records a failure even when a stored value no longer fits the type', async () => {
        const s = setup()

        await s.announce()
        s.stored().fields = { artifact: { no: 'longer text' } } as never
        expect(await s.announce({ status: 'failed', payload: {} })).toMatchObject({
            outcome: 'status_changed',
            release: { status: 'failed' }
        })
    })

    it('keeps the link and ref when the same commit is rebuilt with other fields', async () => {
        const s = setup()

        await s.announce({ url: 'https://ci.example.com/1', ref: 'refs/heads/main' })
        expect(await s.announce({ payload: { fields: { artifact: 'app-2.aab' } } })).toMatchObject({
            outcome: 'reannounced',
            release: { revision: 2, url: 'https://ci.example.com/1', ref: 'refs/heads/main' }
        })
    })

    it('reads a ref that is the tag itself as no branch', async () => {
        expect(
            await setup().announce({
                ref: 'mobile-v1.4.2',
                releaseTypes: [releaseType('mobile', { branches: ['main'] })]
            })
        ).toMatchObject({ ok: true })
    })

    it('takes a failed build’s result as the status when none is given', async () => {
        const failures = releaseType('mobile', {
            detection: {
                sources: [
                    { kind: 'ci_run', source: 'gh', workflow: 'ci.yml', conclusion: ['success', 'failure'] }
                ]
            }
        })

        expect(
            await setup().announce({
                releaseTypes: [failures],
                source: { kind: 'ci_run', source: 'gh', workflow: 'ci.yml', conclusion: 'failure' }
            })
        ).toMatchObject({ release: { status: 'failed' } })
    })

    it('re-reads the version and source of a rebuild against the current config', async () => {
        const s = setup()

        await s.announce()
        const unversioned = {
            ...mobile,
            version: { scheme: 'none' as const },
            detection: {
                sources: [{ kind: 'scm_tag' as const, source: 'gh', conclusion: ['success' as const] }]
            }
        }

        expect(
            await s.announce({
                releaseTypes: [unversioned],
                commitSha: 'abcdef1234',
                source: { kind: 'scm_tag', source: 'gh' }
            })
        ).toMatchObject({
            outcome: 'reannounced',
            release: {
                version: { scheme: 'none', raw: 'mobile-v1.4.2' },
                versionSort: expect.stringMatching(/^r:/),
                source: 'scm_tag'
            }
        })
    })

    it('says which fields it ignored', async () => {
        expect(await setup().announce({ payload: { fields: { artifact: 'a', imgae: 'x' } } })).toMatchObject({
            ok: true,
            warnings: [{ field: 'imgae' }]
        })
    })

    it('does not find or change a release of another organization', async () => {
        const s = setup()

        await s.announce()
        expect(await s.announce({ orgId: 'org-2' })).toMatchObject({ outcome: 'created' })
        expect(s.releases.releases.map((release) => release.orgId)).toEqual(['org-1', 'org-2'])
    })
})

describe('a superseded release announced again', () => {
    async function superseded() {
        const s = setup()

        await s.announce()
        Object.assign(s.stored(), { status: 'superseded', supersededBy: 'newer' })
        return s
    }

    it('stays superseded and posts no card when the build is the same', async () => {
        const s = await superseded()

        expect(await s.announce()).toMatchObject({ outcome: 'unchanged', release: { status: 'superseded' } })
        expect(s.releases.writes).toHaveLength(1)
    })

    it('stays superseded through a new revision', async () => {
        const s = await superseded()

        expect(await s.announce({ commitSha: 'abcdef1234' })).toMatchObject({
            outcome: 'reannounced',
            release: { status: 'superseded', supersededBy: 'newer', revision: 2, readyAt: clock.now() }
        })
        expect(s.write(1)).toMatchObject({ supersede: false, restore: false })
        expect(s.jobs(1)).toEqual(['notify.card'])
    })

    it('stays superseded through a rebuild or retry that starts as building', async () => {
        const s = await superseded()
        const readyBefore = new Date('2026-12-01T00:00:00Z')

        s.stored().readyAt = readyBefore

        expect(await s.announce({ status: 'building' })).toMatchObject({
            outcome: 'unchanged',
            release: { status: 'superseded' }
        })
        // Its new build is not finished: a restore would make it building. It keeps the time it was
        // ready before it was superseded, which a restore compares.
        expect(await s.announce({ status: 'building', commitSha: 'abcdef1234' })).toMatchObject({
            outcome: 'reannounced',
            release: { status: 'superseded', supersededBy: 'newer', buildPending: true, readyAt: readyBefore }
        })
        // The build finishing is recorded, though the release stays superseded.
        expect(await s.announce({ commitSha: 'abcdef1234' })).toMatchObject({
            outcome: 'updated',
            release: { status: 'superseded', buildPending: false, readyAt: readyBefore }
        })
        expect(s.write(2).events).toEqual([
            expect.objectContaining({
                type: 'announced',
                payload: expect.objectContaining({ buildFinished: true })
            })
        ])
        expect(await s.announce({ commitSha: 'abcdef1234' })).toMatchObject({ outcome: 'unchanged' })
    })

    it('fills the pending rebuild of a superseded release in place, and needs its required fields', async () => {
        const s = await superseded()
        const notes = releaseType('mobile', {
            pattern: 'mobile-v*',
            fields: [artifact, { ...artifact, key: 'notes', label: 'Notes', required: false }]
        })

        await s.announce({ releaseTypes: [notes], status: 'building', commitSha: 'abcdef1234', payload: {} })
        expect(
            await s.announce({
                releaseTypes: [notes],
                status: 'building',
                commitSha: 'abcdef1234',
                payload: { fields: { notes: 'x' } }
            })
        ).toMatchObject({
            outcome: 'updated',
            release: { revision: 2, buildPending: true, fields: { notes: 'x' } }
        })
        // Its build cannot finish without the required field.
        expect(
            await s.announce({ releaseTypes: [notes], commitSha: 'abcdef1234', payload: {} })
        ).toMatchObject({ ok: false, error: { code: 'release.missing_fields' } })
    })

    it('fails a superseded release whose pending rebuild reports failure', async () => {
        const s = await superseded()
        const failures = {
            ...mobile,
            detection: {
                sources: [{ kind: 'api' as const, conclusion: ['success' as const, 'failure' as const] }]
            }
        }

        await s.announce({ status: 'building', commitSha: 'abcdef1234' })
        expect(
            await s.announce({
                releaseTypes: [failures],
                commitSha: 'abcdef1234',
                source: { kind: 'api', conclusion: 'failure' }
            })
        ).toMatchObject({ outcome: 'status_changed', release: { status: 'failed', buildPending: false } })
    })

    it('fails, hands back what it superseded, and remembers it lost its place', async () => {
        const s = await superseded()

        expect(await s.announce({ status: 'failed' })).toMatchObject({
            outcome: 'status_changed',
            release: { status: 'failed', supersededBy: 'newer' }
        })
        expect(s.write(1)).toMatchObject({ restore: true, resupersede: false })
        expect(s.releases.writes[1]?.update?.expireOpenRuns).toBe('release_failed')
        // Ready again: the store checks for a newer ready release before letting it stand.
        expect(await s.announce()).toMatchObject({ outcome: 'status_changed', release: { status: 'ready' } })
        expect(s.write(2)).toMatchObject({ resupersede: true })
    })

    it('remembers it lost its place through a failed rebuild too', async () => {
        const s = await superseded()

        expect(await s.announce({ status: 'failed', commitSha: 'abcdef1234' })).toMatchObject({
            outcome: 'reannounced',
            release: { status: 'failed', supersededBy: 'newer' }
        })
    })

    it('keeps the time it was first ready when it is ready again after losing its place', async () => {
        const s = await superseded()
        const firstReady = new Date('2026-12-01T00:00:00Z')

        s.stored().readyAt = firstReady
        await s.announce({ status: 'failed' })
        expect(await s.announce()).toMatchObject({ release: { status: 'ready', readyAt: firstReady } })
    })

    it('stands on its own when the type has stopped superseding', async () => {
        const s = await superseded()
        const keeps = [lifecycle({ supersede: false })]

        await s.announce({ status: 'failed', releaseTypes: keeps })
        expect(s.write(1)).toMatchObject({ restore: true, restoreRepoints: false })
        expect(await s.announce({ releaseTypes: keeps })).toMatchObject({
            release: { status: 'ready', supersededBy: null }
        })
        expect(s.write(2)).toMatchObject({ resupersede: false })
    })

    it('is ready again on a ready announce once the type has stopped superseding (03 D-03.32)', async () => {
        const s = await superseded()
        const keeps = [lifecycle({ supersede: false })]

        expect(await s.announce({ releaseTypes: keeps })).toMatchObject({
            outcome: 'status_changed',
            release: { status: 'ready', supersededBy: null, buildPending: false }
        })
        expect(s.write(1)).toMatchObject({ supersede: false, resupersede: false })
    })

    it('takes the status of its rebuild once the type has stopped superseding', async () => {
        const s = await superseded()
        const keeps = [lifecycle({ supersede: false })]

        expect(
            await s.announce({ releaseTypes: keeps, commitSha: 'bbbbbbb1', status: 'building' })
        ).toMatchObject({ outcome: 'reannounced', release: { status: 'building', buildPending: false } })
        expect(s.write(1)).toMatchObject({ restore: true })
        expect(await s.announce({ releaseTypes: keeps, commitSha: 'bbbbbbb1' })).toMatchObject({
            release: { status: 'ready', supersededBy: null }
        })
    })

    it('posts a card when a superseded release gets a new link', async () => {
        const s = await superseded()

        await s.announce({ url: 'https://ci.example.com/2' })
        expect(s.jobs(1)).toEqual(['notify.card'])
    })
})

describe('a release a person creates (03 §7.2 `manual`)', () => {
    const optional = { ...artifact, key: 'note', label: 'Note', required: false } as const
    const both = { kind: 'manual' as const, conclusion: ['success' as const] }
    const types = (changes: Partial<typeof mobile.lifecycle> = {}, fields = [optional]) => [
        {
            ...lifecycle(changes),
            detection: { sources: [both, { ...both, kind: 'api' as const }] },
            // Where CI puts it in an announce; a person fills it in under its key.
            fields: [{ ...artifact, from: 'build.output' }, ...fields]
        }
    ]
    const byHand = (changes: Partial<typeof mobile.lifecycle> = {}) => ({
        source: { kind: 'manual' as const },
        actor: 'user:u1',
        releaseTypes: types(changes)
    })
    const ci = (changes: Partial<typeof mobile.lifecycle> = {}) => ({
        releaseTypes: types(changes),
        payload: { build: { output: 'app.aab' } }
    })
    const exists = { ok: false, error: { code: 'release.exists', status: 409 } }

    it('reads each field by its key, and is ready', async () => {
        const s = setup()

        expect(await s.announce(byHand())).toMatchObject({
            ok: true,
            outcome: 'created',
            release: { status: 'ready', source: 'manual', fields: { artifact: 'app.aab' } }
        })
    })

    it.each(['update', 'reject'] as const)(
        'refuses another build of it, whatever the type does with a re-announce (%s)',
        async (reannounce) => {
            const s = setup()
            await s.announce(byHand({ reannounce }))

            expect(await s.announce({ ...byHand({ reannounce }), commitSha: 'b'.repeat(40) })).toMatchObject(
                exists
            )
            expect(s.releases.writes).toHaveLength(1)
        }
    )

    // A page whose send got no answer says that sending the same again is safe.
    it('answers the same send again as unchanged, whatever kind its fields are, and writes nothing', async () => {
        const s = setup()
        const of = (key: string, type: string) => ({ ...optional, key, type }) as never
        const releaseTypes = types({}, [of('count', 'number'), of('extra', 'json'), of('due', 'datetime')])
        const fields = {
            artifact: 'app.aab',
            count: '3',
            extra: { b: 1, a: [true, null] },
            due: '2026-12-26T10:30:00+07:00'
        }
        const send = {
            ...byHand(),
            releaseTypes,
            ref: 'main',
            url: 'https://acme.test/r/1',
            payload: { fields }
        }
        await s.announce(send)

        expect(await s.announce(send)).toMatchObject({ ok: true, outcome: 'unchanged' })
        expect(s.releases.writes).toHaveLength(1)
    })

    it('takes a shorter SHA of the commit as the same send', async () => {
        const s = setup()
        await s.announce(byHand())

        expect(await s.announce({ ...byHand(), commitSha: '9F2C1AB' })).toMatchObject({
            outcome: 'unchanged'
        })
        expect(s.releases.writes).toHaveLength(1)
    })

    it.each<[string, Partial<AnnounceInput>]>([
        ['a ref that was not there', { ref: 'refs/heads/main' }],
        ['a link that was not there', { url: 'https://acme.test/releases/1' }],
        ['another field value', { payload: { fields: { artifact: 'other.aab' } } }],
        ['one field more', { payload: { fields: { artifact: 'app.aab', note: 'late' } } }]
    ])('refuses a later send with %s', async (_what, changed) => {
        const s = setup()
        await s.announce(byHand())

        expect(await s.announce({ ...byHand(), ...changed })).toMatchObject(exists)
        expect(s.releases.writes).toHaveLength(1)
    })

    it.each<[string, Partial<AnnounceInput>]>([
        ['no commit', { commitSha: null }],
        ['no field', { payload: {} }],
        ['an emptied field', { payload: { fields: { artifact: '' } } }]
    ])('takes what a later send leaves out as agreeing: %s', async (_what, changed) => {
        const s = setup()
        await s.announce(byHand())

        expect(await s.announce({ ...byHand(), ...changed })).toMatchObject({ outcome: 'unchanged' })
        expect(s.releases.writes).toHaveLength(1)
    })

    it('refuses a later send with a value that a field the release lacks cannot take', async () => {
        const s = setup()
        const releaseTypes = types({}, [{ ...optional, type: 'number' } as never])
        await s.announce({ ...byHand(), releaseTypes })
        const payload = { fields: { artifact: 'app.aab', note: 'many' } }

        expect(await s.announce({ ...byHand(), releaseTypes, payload })).toMatchObject(exists)
        expect(s.releases.writes).toHaveLength(1)
    })

    it('answers the first send again the same, whatever the configuration has become since', async () => {
        const s = setup()
        const note = (value: string) => ({ ...optional, default: value }) as never
        await s.announce({ ...byHand(), releaseTypes: types({}, [note('a')]) })
        const since = { ...optional, key: 'since', default: 'x' } as const
        const region = { ...optional, key: 'region', required: true } as const
        const [type] = types({}, [note('b'), since as never, region as never])
        // The field no longer takes the value it holds, and that value sent again is still the same one.
        const fields = type?.fields.map((def) => (def.key === 'artifact' ? { ...def, type: 'number' } : def))
        const releaseTypes = [{ ...type, fields }] as never

        expect(await s.announce({ ...byHand(), releaseTypes })).toMatchObject({ outcome: 'unchanged' })
        expect(s.releases.writes).toHaveLength(1)
    })

    it('fills in a building release without replacing what it holds', async () => {
        const s = setup()
        const first = { ...byHand({ readyOn: 'fields_complete' }), payload: { fields: { note: 'one' } } }
        await s.announce(first)
        const second = (fields: Record<string, string>) =>
            s.announce({ ...first, actor: 'user:u2', payload: { fields } })

        expect(await second({ artifact: 'app.aab', note: 'two' })).toMatchObject(exists)
        expect(s.releases.writes).toHaveLength(1)
        expect(await second({ artifact: 'app.aab' })).toMatchObject({
            release: { status: 'ready', fields: { note: 'one', artifact: 'app.aab' } }
        })
        // The send that completed it, once more.
        expect(await second({ artifact: 'app.aab' })).toMatchObject({ outcome: 'unchanged' })
        expect(s.releases.writes).toHaveLength(2)
    })

    it('leaves to CI a ready release that CI builds again', async () => {
        const s = setup()
        await s.announce(byHand())
        await s.announce({ ...ci(), status: 'failed' })
        await s.announce({ ...ci(), status: 'building' })

        expect(s.stored()).toMatchObject({ status: 'building', source: 'api', announcedBy: 'token:ci' })
        expect(await s.announce(byHand())).toMatchObject(exists)
        expect(s.releases.writes).toHaveLength(3)
    })

    it('leaves to CI what CI has announced since, also where that brought nothing new', async () => {
        const s = setup()
        const incomplete = { ...byHand({ readyOn: 'fields_complete' }), payload: {} }
        await s.announce(incomplete)
        const told = await s.announce({
            releaseTypes: types({ readyOn: 'fields_complete' }),
            payload: {},
            status: 'building'
        })

        expect(told).toMatchObject({
            ok: true,
            outcome: 'updated',
            release: { status: 'building', source: 'api' }
        })
        expect(s.write(1)).toMatchObject({
            events: [{ type: 'fields_updated', payload: { changed: ['source'] }, actor: 'token:ci' }],
            jobs: []
        })
        expect(await s.announce(byHand({ readyOn: 'fields_complete' }))).toMatchObject(exists)
        expect(s.releases.writes).toHaveLength(2)
    })

    it('leaves a release that CI is building to CI', async () => {
        const s = setup()
        await s.announce({ ...ci(), status: 'building' })

        expect(await s.announce(byHand())).toMatchObject(exists)
    })
})

describe('a re-announce of another build (10 §14)', () => {
    it('makes a new revision for a new commit, expiring runs that had not started', async () => {
        const s = setup()

        await s.announce()
        expect(await s.announce({ commitSha: 'abcdef1234' })).toMatchObject({
            ok: true,
            outcome: 'reannounced',
            release: { revision: 2, commitSha: 'abcdef1234', enrichedAt: null, status: 'ready' }
        })
        expect(s.releases.writes[1]).toMatchObject({
            update: { expireOpenRuns: 'release_changed', set: { revision: 2 } },
            write: {
                events: [{ type: 'reannounced', payload: { revision: 2, previousCommitSha: '9f2c1ab4e' } }],
                restore: false
            }
        })
        expect(s.jobs(1)).toEqual(['notify.card'])
    })

    it('treats changed fields of a release already built like a new commit', async () => {
        const s = setup()

        await s.announce()
        expect(await s.announce({ payload: { fields: { artifact: 'app-2.aab' } } })).toMatchObject({
            outcome: 'reannounced',
            release: { revision: 2, fields: { artifact: 'app-2.aab' } }
        })
    })

    it('restores what a ready release superseded when its new revision fails', async () => {
        const s = setup()

        await s.announce()
        await s.announce({ commitSha: 'abcdef1234', status: 'failed' })
        expect(s.write(1)).toMatchObject({ restore: true, supersede: false })
    })

    it('refuses a different commit when the type does not take re-announcements', async () => {
        const s = setup()
        const strict = [lifecycle({ reannounce: 'reject' })]

        await s.announce({ releaseTypes: strict })
        expect(await s.announce({ releaseTypes: strict, commitSha: 'abcdef1234' })).toMatchObject({
            ok: false,
            error: { code: 'release.reannounce_rejected', status: 409 }
        })
        // The same content is still fine.
        expect(await s.announce({ releaseTypes: strict })).toMatchObject({ ok: true, outcome: 'unchanged' })
    })

    it('refuses a withdrawn release', async () => {
        const s = setup()

        await s.announce()
        s.stored().status = 'withdrawn'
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
        const lost = await s.announce({ commitSha: '1234abcdef' })
        if (lost.ok) throw new Error('The announcement was taken.')
        expect(lost.error).toMatchObject({
            code: 'release.contended',
            status: 503,
            hint: expect.stringContaining('Retry'),
            words: {
                message: [{ id: 'release.contended', params: { tag: 'mobile-v1.4.2' } }],
                hint: [{ id: 'release.contended_fix' }]
            }
        })
        expect(untold(lost.error)).toEqual([])
    })
})

describe('the authors of a release', () => {
    const ann = { name: 'Ann', login: 'ann', commits: 3 }
    const bo = { name: 'Bo', login: null, commits: 1 }

    it('are kept as an announce names them, and read by a field that asks for the list', async () => {
        const s = setup()
        const who = { ...artifact, key: 'who', type: 'json', required: false, from: 'authors' } as const
        const releaseTypes = [{ ...mobile, fields: [artifact, who] }]
        const authors = [
            { name: 'Bo', commits: 1 },
            { ...ann, email: 'ann@acme.test' }
        ]
        const result = await s.announce({
            releaseTypes,
            authors,
            payload: { fields: { artifact: 'app.aab' }, authors }
        })

        expect(result).toMatchObject({
            ok: true,
            release: { authors: [ann, bo], fields: { who: [ann, bo] } },
            warnings: [{ field: 'authors' }]
        })
        expect(JSON.stringify([s.releases.releases, s.releases.writes])).not.toContain('acme.test')
    })

    it('are kept when the same commit leaves them out, and dropped for another commit', async () => {
        const s = setup()

        await s.announce({ authors: [ann] })
        expect(await s.announce()).toMatchObject({ outcome: 'unchanged', release: { authors: [ann] } })
        expect(await s.announce({ commitSha: 'abcdef1234' })).toMatchObject({
            outcome: 'reannounced',
            release: { revision: 2, authors: [] }
        })
    })

    it.each([
        ['has no name', [{ name: '', commits: 0 }]],
        ['is no entry', ['Ann']],
        ['is an address only', [{ name: 'ann@buildhost' }]]
    ])('stay when nothing in the list sent can be kept: each %s', async (_, sent) => {
        const s = setup()

        await s.announce({ authors: [ann] })
        expect(await s.announce({ authors: sent })).toMatchObject({
            ok: true,
            outcome: 'unchanged',
            release: { revision: 1, authors: [ann] },
            warnings: expect.arrayContaining([expect.objectContaining({ field: 'authors' })])
        })
    })

    it('compare a field that stored the list as it was sent as the list would be kept', async () => {
        const s = setup()
        const who = { ...artifact, key: 'who', type: 'json', required: false, from: 'authors' } as const
        const releaseTypes = [{ ...lifecycle({ reannounce: 'reject' }), fields: [artifact, who] }]
        const sent = [{ name: 'Bo' }, { name: 'Ann', email: 'ann@acme.test', commits: 3 }]
        const payload = { fields: { artifact: 'app.aab' }, authors: sent }

        // As stored before authors were kept: the field took the body's list, and the release none.
        await s.announce({ releaseTypes, payload })
        expect(await s.announce({ releaseTypes, payload, authors: sent })).toMatchObject({
            ok: true,
            outcome: 'updated',
            release: { revision: 1, authors: [{ name: 'Ann' }, { name: 'Bo' }] }
        })
        // The field is written as kept, in place: its address is gone.
        expect(JSON.stringify(s.stored())).not.toContain('acme.test')
        // A list that says other than that one is still another build.
        expect(
            await s.announce({ releaseTypes, payload: { ...payload, authors: [ann] }, authors: [ann] })
        ).toMatchObject({ ok: false, error: { code: 'release.reannounce_rejected' } })
    })

    it('make a new revision of a finished release when the list changes or is cleared', async () => {
        const s = setup()

        await s.announce({ authors: [ann, bo] })
        expect(await s.announce({ authors: [bo, ann] })).toMatchObject({ outcome: 'unchanged' })
        expect(await s.announce({ authors: [ann] })).toMatchObject({
            outcome: 'reannounced',
            release: { revision: 2, authors: [ann] }
        })
        expect(s.releases.writes[1]?.update?.expireOpenRuns).toBe('release_changed')
        expect(await s.announce({ authors: [] })).toMatchObject({
            outcome: 'reannounced',
            release: { revision: 3, authors: [] }
        })
    })

    it('are refused like a field where the type takes no re-announcement', async () => {
        const s = setup()
        const releaseTypes = [lifecycle({ reannounce: 'reject' })]

        await s.announce({ releaseTypes, authors: [ann] })
        expect(await s.announce({ releaseTypes, authors: [bo] })).toMatchObject({
            ok: false,
            error: { code: 'release.reannounce_rejected' }
        })
        expect(s.stored().authors).toEqual([ann])
    })

    it('are written in place the first time a finished release is told them', async () => {
        const s = setup()
        const releaseTypes = [lifecycle({ reannounce: 'reject' })]

        await s.announce({ releaseTypes })
        expect(await s.announce({ releaseTypes, authors: [ann] })).toMatchObject({
            ok: true,
            outcome: 'updated',
            release: { revision: 1, authors: [ann] }
        })
        expect(s.releases.writes[1]?.update?.expireOpenRuns).toBeUndefined()
        // The event says that they changed, and nobody's name.
        expect(s.write(1).events).toEqual([
            { type: 'fields_updated', payload: { changed: ['authors'] }, actor: 'token:ci' }
        ])
        expect(s.jobs(1)).toContain('notify.card')
    })

    it('are replaced in place while the release is still building', async () => {
        const s = setup()

        await s.announce({ authors: [ann], status: 'building' })
        expect(await s.announce({ authors: [bo], status: 'building' })).toMatchObject({
            outcome: 'updated',
            release: { revision: 1, authors: [bo] }
        })
    })
})

describe('the changes and build link of a release', () => {
    const link = 'https://ci.acme.test/runs/1'
    const messages = (s: ReturnType<typeof setup>) => s.stored().changes.map(({ message }) => message)

    it('are kept as an announce lists them, and read by a field that asks for the list', async () => {
        const s = setup()
        const list = { ...artifact, key: 'list', type: 'json', required: false, from: 'changes' } as const
        const releaseTypes = [{ ...mobile, fields: [artifact, list] }]
        const changes = [
            { message: 'fix: one (ann@acme.test)\n\nbody', sha: 'ABCD1234', email: 'ann@acme.test' },
            'feat: two'
        ]
        const result = await s.announce({
            releaseTypes,
            changes,
            buildUrl: ` ${link} `,
            payload: { fields: { artifact: 'app.aab' }, changes }
        })

        expect(result).toMatchObject({
            ok: true,
            release: {
                changesCount: 2,
                buildUrl: link,
                fields: { list: [{ message: 'fix: one ( )', sha: 'abcd1234' }, { message: 'feat: two' }] }
            },
            warnings: [{ field: 'changes' }, { field: 'changes' }]
        })
        expect(messages(s)).toEqual(['fix: one ( )', 'feat: two'])
        expect(JSON.stringify([s.releases.releases, s.releases.writes])).not.toContain('ann@')
        // The same list again, with its field reading it, is nothing new.
        expect(
            await s.announce({
                releaseTypes,
                changes,
                payload: { fields: { artifact: 'app.aab' }, changes }
            })
        ).toMatchObject({ outcome: 'unchanged' })
    })

    it('give a field nothing where the body leaves them out, and take a list already read', async () => {
        const s = setup()
        const list = { ...artifact, key: 'list', type: 'json', required: false, from: 'changes' } as const
        const result = await s.announce({
            releaseTypes: [{ ...mobile, fields: [artifact, list] }],
            readChanges: keptChanges(['fix: one (ann@acme.test)']),
            payload: { fields: { artifact: 'app.aab' } }
        })

        expect(result).toMatchObject({
            ok: true,
            release: { changesCount: 1 },
            warnings: [{ field: 'changes' }]
        })
        expect(result.ok && result.release.fields).toEqual({ artifact: 'app.aab' })
        expect(messages(s)).toEqual(['fix: one ( )'])
    })

    it.each(['changes', 'authors'])(
        'do not stand in for what a field reads under `%s` when no list is given',
        async (from) => {
            const list = { ...artifact, key: 'list', type: 'json', required: false, from } as const
            const releaseTypes = [{ ...lifecycle({ reannounce: 'reject' }), fields: [artifact, list] }]
            const sent = (url: string) => ({
                releaseTypes,
                payload: { fields: { artifact: 'app.aab' }, [from]: [{ url }] }
            })
            const s = setup()

            await s.announce(sent('one'))
            expect(await s.announce(sent('two'))).toMatchObject({
                ok: false,
                error: { code: 'release.reannounce_rejected' }
            })
        }
    )

    it('are kept when the same commit leaves them out, and dropped for another commit', async () => {
        const s = setup()

        await s.announce({ changes: ['one'], buildUrl: link })
        expect(await s.announce()).toMatchObject({
            outcome: 'unchanged',
            release: { changesCount: 1, buildUrl: link }
        })
        expect(await s.announce({ commitSha: 'abcdef1234' })).toMatchObject({
            outcome: 'reannounced',
            release: { revision: 2, changes: [], changesCount: 0, buildUrl: null }
        })
    })

    it('make a new revision of a finished release when the list changes or is cleared', async () => {
        const s = setup()

        await s.announce({ changes: ['one', 'two'] })
        expect(await s.announce({ changes: ['one', 'two'] })).toMatchObject({ outcome: 'unchanged' })
        expect(await s.announce({ changes: ['two', 'one'] })).toMatchObject({
            outcome: 'reannounced',
            release: { revision: 2 }
        })
        expect(s.releases.writes[1]?.update?.expireOpenRuns).toBe('release_changed')
        expect(await s.announce({ changes: [] })).toMatchObject({
            outcome: 'reannounced',
            release: { revision: 3, changes: [], changesCount: 0 }
        })
    })

    it('are untouched by a list in which nothing can be kept', async () => {
        const s = setup()

        await s.announce({ changes: ['one'] })
        expect(await s.announce({ changes: [null, {}, 7] })).toMatchObject({
            outcome: 'unchanged',
            release: { revision: 1, changesCount: 1 },
            warnings: [{ field: 'changes', message: expect.stringContaining('3 of the changes') }]
        })
    })

    it('are written in place the first time a finished release is told them', async () => {
        const s = setup()
        const releaseTypes = [lifecycle({ reannounce: 'reject' })]

        await s.announce({ releaseTypes })
        expect(await s.announce({ releaseTypes, changes: ['one'] })).toMatchObject({
            ok: true,
            outcome: 'updated',
            release: { revision: 1, changesCount: 1 }
        })
        expect(s.releases.writes[1]?.update?.expireOpenRuns).toBeUndefined()
        // The event says that they changed, and nothing of what they say.
        expect(s.write(1).events).toEqual([
            { type: 'fields_updated', payload: { changed: ['changes'] }, actor: 'token:ci' }
        ])
        expect(s.jobs(1)).toContain('notify.card')
        expect(await s.announce({ releaseTypes, changes: ['two'] })).toMatchObject({
            ok: false,
            error: { code: 'release.reannounce_rejected' }
        })
        expect(messages(s)).toEqual(['one'])
    })

    it('are replaced in place while the release is still building', async () => {
        const s = setup()

        await s.announce({ changes: ['one'], status: 'building' })
        expect(await s.announce({ changes: ['two'], status: 'building' })).toMatchObject({
            outcome: 'updated',
            release: { revision: 1 }
        })
        expect(messages(s)).toEqual(['two'])
    })

    it('take another build link in place, as every run of a build has its own', async () => {
        const s = setup()
        const releaseTypes = [lifecycle({ reannounce: 'reject' })]

        await s.announce({ releaseTypes, buildUrl: link })
        expect(await s.announce({ releaseTypes, buildUrl: `${link}0` })).toMatchObject({
            ok: true,
            outcome: 'updated',
            release: { revision: 1, buildUrl: `${link}0` }
        })
        expect(s.releases.writes[1]?.update?.expireOpenRuns).toBeUndefined()
    })

    it('refuse a build link that is not https', async () => {
        const s = setup()

        expect(await s.announce({ buildUrl: 'http://ci.acme.test/1' })).toMatchObject({
            ok: false,
            error: { code: 'release.invalid_url', message: expect.stringContaining('build') }
        })
        expect(s.releases.releases).toEqual([])
    })
})

describe('what names a refusal, so that a page can say it', () => {
    type Sent = Partial<AnnounceInput>
    const manual = (also: object = {}) =>
        releaseType('mobile', {
            detection: { sources: [{ kind: 'manual', conclusion: ['success'] }] },
            ...also
        })
    const byHand = { source: { kind: 'manual' as const }, actor: 'user:u1', releaseTypes: [manual()] }

    async function refusal(sent: Sent, before?: Sent, then?: (release: ReleaseRecord) => void) {
        const s = setup()
        if (before) await s.announce(before)
        then?.(s.stored())
        const result = await s.announce(sent)
        if (result.ok) throw new Error('The announcement was taken.')

        return result.error
    }
    const ids = (parts: unknown) => (parts as Array<{ id?: string }> | undefined)?.map(({ id }) => id)

    it.each<[string, Sent, string, string]>([
        [
            'a tag too long',
            { tag: `mobile-v${'1'.repeat(300)}` },
            'release.invalid_tag.long',
            'release.invalid_tag.send'
        ],
        [
            'a tag with a space',
            { tag: 'mobile-v1 ' },
            'release.invalid_tag.spaces',
            'release.invalid_tag.send'
        ],
        [
            'a tag with NUL',
            { tag: 'mobile-v1\u0000' },
            'release.invalid_tag.unsafe',
            'release.invalid_tag.send'
        ],
        ['a type the project lacks', { typeId: 'web' }, 'release.unknown_type', 'release.unknown_type_fix'],
        [
            'a sender no type takes',
            { source: { kind: 'manual' } },
            'release.source_not_accepted.any',
            'release.source_hint.offered'
        ],
        [
            'a sender the named type does not take',
            { source: { kind: 'manual' }, typeId: 'mobile' },
            'release.source_not_accepted.type',
            'release.source_hint.offered'
        ],
        [
            'a sender where no type has a source to offer',
            { releaseTypes: [releaseType('mobile', { detection: { sources: [] } })] },
            'release.source_not_accepted.any',
            'release.source_hint.add'
        ],
        [
            'a tag no type takes',
            { tag: 'desktop-v1.0.0' },
            'release.no_matching_type.any',
            'release.no_matching_type.expected'
        ],
        [
            'a tag the named type does not take',
            { tag: 'desktop-v1.0.0', typeId: 'mobile' },
            'release.no_matching_type.type',
            'release.no_matching_type.expected'
        ],
        [
            'a branch the type does not take',
            { ref: 'refs/heads/dev', releaseTypes: [releaseType('mobile', { branches: ['main'] })] },
            'release.branch_not_allowed',
            'release.branch_not_allowed_fix'
        ],
        [
            'a tag with no version',
            { tag: 'mobile-vnext' },
            'release.version_unreadable',
            'release.version_unreadable_fix'
        ],
        [
            'a tag two types take',
            { releaseTypes: [mobile, releaseType('other', { pattern: 'mobile-v*' })] },
            'release.ambiguous_type',
            'release.ambiguous_type_fix'
        ],
        ['a long ref', { ref: 'x'.repeat(300) }, 'release.invalid_ref', 'release.invalid_ref_fix'],
        ['a commit', { commitSha: 'not-a-sha' }, 'release.invalid_commit', 'release.invalid_commit_fix'],
        ['a link', { url: 'http://ci.example.com/1' }, 'release.invalid_url', 'release.invalid_url_fix'],
        [
            'a field value',
            { payload: { fields: { artifact: { a: 1 } } } },
            'release.field_invalid.text',
            'release.invalid_fields_fix'
        ],
        [
            'a missing field',
            { ...byHand, payload: {} },
            'release.missing_fields',
            'release.missing_fields_fill'
        ]
    ])('names %s', async (_, sent, message, hint) => {
        const fields = { releaseTypes: [manual({ fields: [artifact] })] }
        const error = await refusal(
            _ === 'a missing field' ? { ...sent, ...fields } : { releaseTypes: [mobile], ...sent }
        )
        const words = error.words as { message?: unknown; hint?: unknown }

        expect(ids(words.message)).toEqual([message])
        expect(ids(words.hint)).toEqual([hint])
        expect(untold(error)).toEqual([])
    })

    it('says which sender is to correct a field', async () => {
        const wrong = { payload: { fields: { artifact: { a: 1 } } } }
        const announced = await refusal(wrong)
        const created = await refusal({
            ...byHand,
            ...wrong,
            releaseTypes: [manual({ fields: [artifact] })]
        })

        expect(announced.words).toMatchObject({ hint: [{ params: { by: 'announce' } }] })
        expect(created.words).toMatchObject({ hint: [{ params: { by: 'hand' } }] })
    })

    it('leaves what a build log reads of a missing field as it is', async () => {
        const error = await refusal({ payload: {} })

        expect(error.hint).toContain('--field artifact=')
        // With no hint words, a page shows the English and marks it as English.
        expect(error.words).toEqual({
            message: [{ id: 'release.missing_fields', params: { fields: ['artifact'] } }]
        })
    })

    it('names a release that is already there, withdrawn or closed to another build', async () => {
        const types = [manual({ fields: [] })]
        const hand = { ...byHand, releaseTypes: types, payload: {} }
        const byPerson = await refusal({ ...hand, commitSha: 'b'.repeat(40) }, hand)
        const byCi = await refusal(
            { ...hand, commitSha: 'b'.repeat(40) },
            { releaseTypes: [{ ...mobile, fields: [] }], payload: {} }
        )
        const withdrawn = await refusal({}, {}, (release) => {
            release.status = 'withdrawn'
        })
        const closed = await refusal(
            { releaseTypes: [lifecycle({ reannounce: 'reject' })], commitSha: 'abcdef1234' },
            {}
        )

        for (const [error, message, hint] of [
            [byPerson, 'release.exists', 'release.exists_by_hand'],
            [byCi, 'release.exists', 'release.exists_announced'],
            [withdrawn, 'release.withdrawn', 'release.withdrawn_fix'],
            [closed, 'release.reannounce_rejected', 'release.reannounce_rejected_fix']
        ] as const) {
            const words = error.words as { message?: unknown; hint?: unknown }
            expect(ids(words.message)).toEqual([message])
            expect(ids(words.hint)).toEqual([hint])
            expect(untold(error)).toEqual([])
        }
    })

    it('names why a result is set aside', async () => {
        const both = {
            ...mobile,
            detection: {
                sources: [
                    { kind: 'api', conclusion: ['success', 'failure'] },
                    { kind: 'ci_run', conclusion: ['success', 'failure'] }
                ]
            }
        } as typeof mobile
        const api = (sent: Sent): Sent => ({ releaseTypes: [both], ...sent })
        const ci = (attempt: number | undefined, sent: Sent = {}): Sent => ({
            releaseTypes: [both],
            source: {
                kind: 'ci_run',
                source: 'web',
                workflow: 'build.yml',
                ...(attempt !== undefined && { attempt })
            },
            ...sent
        })
        const warned = async (before: Sent, sent: Sent) => {
            const s = setup()
            await s.announce(before)
            const result = await s.announce(sent)
            if (!result.ok) throw new Error(result.error.message)
            const [warning] = result.warnings
            expect(untold(warning ?? {})).toEqual([])

            return warning?.words
        }
        const failure = { source: { kind: 'api' as const, conclusion: 'failure' as const } }

        expect(await warned(api({}), api({ ...failure, commitSha: 'abcdef1234' }))).toEqual({
            id: 'release.ignored.other_commit',
            params: { commit: 'abcdef1234', held: '9f2c1ab4e' }
        })
        expect(await warned(ci(3), ci(2, { status: 'failed' }))).toEqual({
            id: 'release.ignored.older_attempt',
            params: { status: 'failed', attempt: 2, held: 3 }
        })
        expect(await warned(ci(2, { status: 'failed' }), ci(undefined, { status: 'building' }))).toEqual({
            id: 'release.ignored.failed_unnumbered'
        })
        expect(await warned(ci(2, { status: 'failed' }), ci(2, { status: 'building' }))).toEqual({
            id: 'release.ignored.failed_attempt',
            params: { held: 2 }
        })
        expect(await warned(api({}), api({ status: 'building' }))).toEqual({
            id: 'release.ignored.finished',
            params: { status: 'building', held: 'ready' }
        })
    })
})
