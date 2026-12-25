// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { configOf, keptChange, release, TOKEN } from './run-card.fixtures.ts'
import {
    MAX_RUN_SNAPSHOT_CHARS,
    readRunReleaseSnapshot,
    runReleaseSnapshot,
    runReleaseSnapshotText,
    snapshotHolds
} from './run-release-snapshot.ts'

const typeWith = (fields: object[]) =>
    configOf((document) => {
        document.releaseTypes[0].fields = fields
    }).releaseTypes[0]
const field = (key: string, showOnCard?: boolean) => ({ key, label: key, type: 'text', showOnCard })

describe('what a run keeps of its release', () => {
    it('keeps the commit, the ref, the link and the fields its cards show, as a card may show them', () => {
        const type = typeWith([field('image'), field('note'), field('internal', false), field('absent')])
        const kept = runReleaseSnapshot(
            release({
                ref: `refs/heads/fix-${TOKEN}`,
                url: 'https://acme.test/notes',
                fields: { image: 'ghcr.io/acme/web:1', note: `token ${TOKEN}`, internal: 'x', stray: 'y' },
                authors: [{ name: `Ann ${TOKEN}`, login: null, commits: 2 }]
            }),
            type
        )

        expect(kept).toEqual({
            v: 1,
            commitSha: release().commitSha,
            ref: 'refs/heads/fix-[REDACTED:github-token]',
            url: 'https://acme.test/notes',
            fields: { image: 'ghcr.io/acme/web:1', note: 'token [REDACTED:github-token]' },
            authors: [{ name: 'Ann [REDACTED:github-token]', login: null, commits: 2 }],
            buildUrl: null,
            changes: [],
            changesCount: 0
        })
        expect(JSON.stringify(kept)).not.toContain(TOKEN)
    })

    it('keeps the newest changes, no more than a card lists, with how many there were', () => {
        const changes = Array.from({ length: 60 }, (_, at) =>
            keptChange(at, { message: `Fix ${TOKEN}`, authorName: `Ann ${TOKEN}`, issueKeys: [TOKEN] })
        )
        const kept = runReleaseSnapshot(
            release({ changes, changesCount: 700, buildUrl: 'https://ci.example.com/builds/1' }),
            undefined
        )

        expect(kept.buildUrl).toBe('https://ci.example.com/builds/1')
        expect(kept.changesCount).toBe(700)
        expect(kept.changes).toHaveLength(50)
        // Only what a card shows of one.
        expect(kept.changes?.[0]).toEqual({
            sha: changes[0]?.sha,
            message: 'Fix [REDACTED:github-token]',
            authorName: 'Ann [REDACTED:github-token]',
            prNumber: 0,
            issueKeys: ['[REDACTED:github-token]']
        })
        expect(JSON.stringify(kept)).not.toContain(TOKEN)
    })

    it('keeps the fields first when it is all too long, then the newest changes that fit', () => {
        const changes = Array.from({ length: 50 }, (_, at) => keptChange(at, { message: 'ก'.repeat(1000) }))
        const built = release({ fields: { note: 'x'.repeat(40_000) }, changes, changesCount: 50 })
        const text = runReleaseSnapshotText(runReleaseSnapshot(built, typeWith([field('note')])))
        const kept = readRunReleaseSnapshot(text)

        expect(text.length).toBeLessThanOrEqual(MAX_RUN_SNAPSHOT_CHARS)
        expect(kept?.fields).toEqual(built.fields)
        expect(kept?.changes?.length).toBeGreaterThan(15)
        expect(kept?.changes?.length).toBeLessThan(25)
        expect(kept?.changes?.[0]?.sha).toBe(changes[0]?.sha)
        expect(kept?.changesCount).toBe(50)
    })

    it.each([`https://u:hunter2@acme.test/notes`, `https://acme.test/notes?token=${TOKEN}`])(
        'keeps no link that carries a credential, and that there was one: %s',
        (url) => {
            const kept = runReleaseSnapshot(release({ url, buildUrl: url }), undefined)

            expect(kept).toMatchObject({ url: null, buildUrl: null, linksWithheld: ['url', 'buildUrl'] })
            expect(readRunReleaseSnapshot(runReleaseSnapshotText(kept))).toEqual(kept)
            expect(snapshotHolds(kept, ['url'])).toBe(false)
            expect(snapshotHolds(kept, ['buildUrl'])).toBe(false)
        }
    )

    it('keeps no field of a type that is gone', () => {
        expect(runReleaseSnapshot(release(), undefined).fields).toEqual({})
    })

    it('reads back what it writes, as text or parsed, and past a key it does not know', () => {
        const kept = runReleaseSnapshot(release(), typeWith([field('image')]))
        const text = runReleaseSnapshotText(kept)

        expect(readRunReleaseSnapshot(text)).toEqual(kept)
        expect(readRunReleaseSnapshot(JSON.parse(text))).toEqual(kept)
        expect(readRunReleaseSnapshot({ ...kept, later: ['new'] })).toEqual(kept)
        expect(runReleaseSnapshotText({ ...kept, later: 'new' } as never)).toBe(text)
    })

    it('leaves out the largest fields of what is too long to keep, and keeps the small ones', () => {
        const fields = {
            image: 'web:1',
            note: 'x'.repeat(MAX_RUN_SNAPSHOT_CHARS),
            log: 'y'.repeat(40_000),
            diff: 'z'.repeat(30_000)
        }
        const type = typeWith(Object.keys(fields).map((key) => field(key)))
        const kept = readRunReleaseSnapshot(
            runReleaseSnapshotText(runReleaseSnapshot(release({ fields }), type))
        )

        expect(kept?.commitSha).toBe(release().commitSha)
        expect(Object.keys(kept?.fields ?? {})).toEqual(['image', 'diff'])
    })

    it('has room for changes once fields too long on their own are left out', () => {
        const built = release({
            fields: { note: 'x'.repeat(MAX_RUN_SNAPSHOT_CHARS) },
            changes: [keptChange(1)],
            changesCount: 1
        })
        const kept = readRunReleaseSnapshot(
            runReleaseSnapshotText(runReleaseSnapshot(built, typeWith([field('note')])))
        )

        expect(kept).toMatchObject({ fields: {}, changesCount: 1, changes: [{ sha: keptChange(1).sha }] })
    })

    const valid = { v: 1, commitSha: null, ref: null, url: null, fields: {} }

    it.each([
        null,
        undefined,
        '',
        '{',
        '"text"',
        { ...valid, v: 2 },
        { ...valid, commitSha: 7 },
        { ...valid, ref: undefined },
        { ...valid, url: ['https://acme.test'] },
        { ...valid, fields: null },
        { ...valid, fields: [] },
        { ...valid, authors: {} },
        { ...valid, authors: [null] },
        { ...valid, authors: [{ name: 'Ann', login: null }] },
        { ...valid, buildUrl: 7 },
        { ...valid, linksWithheld: 'url' },
        { ...valid, linksWithheld: ['fields'] },
        { ...valid, changes: [] },
        { ...valid, changesCount: 1 },
        { ...valid, changes: {}, changesCount: 1 },
        { ...valid, changes: [null], changesCount: 1 },
        {
            ...valid,
            changes: [{ sha: 'a', message: 'b', authorName: null, prNumber: null }],
            changesCount: 1
        },
        {
            ...valid,
            changes: [{ sha: 'a', message: 'b', authorName: null, prNumber: '1', issueKeys: [] }],
            changesCount: 1
        }
    ])('reads %j as none', (stored) => {
        expect(readRunReleaseSnapshot(stored)).toBeNull()
    })

    it('reads one that was kept before changes and the build link were', () => {
        expect(readRunReleaseSnapshot(valid)).toEqual(valid)
    })

    it('writes nothing it could not read back', () => {
        expect(() => runReleaseSnapshotText({ ...valid, fields: [] } as never)).toThrow(TypeError)
    })
})
