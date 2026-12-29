// SPDX-License-Identifier: Apache-2.0
// ReleaseStore contract (.plan/10 §8, §14): the same scenarios on SQLite, D1 and Postgres.

import type { ReleaseType } from '@grantgate/config-model'
import {
    announceRelease,
    type KeptChange,
    MAX_CHANGES,
    type NewRelease,
    parseVersion,
    RELEASE_CARD_JOB,
    type ReleaseChanges,
    type ReleaseRecord,
    type ReleaseSummary,
    type ReleaseVersion,
    versionSortKey
} from '@grantgate/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import { lockWaits } from './pg-lock.fixtures.ts'
import { createPgReleaseStore } from './pg-release-store.ts'
import type { PgDb } from './pg-store.ts'
import { release as releaseTable } from './schema/pg.ts'
import type { ExternalResult, NewJob, Store } from './store.ts'

const org = ids.next()
const configRevision = ids.next()
const scope = { orgId: org }

describe.each(harnesses)('ReleaseStore on %s', (dialect, make) => {
    let harness: Harness
    let store: Store
    let project: string

    beforeAll(async () => {
        harness = make()
        store = await harness.open()
    })

    afterAll(async () => {
        await store.close()
        await harness.dispose()
    })

    const scenario = (title: string, body: () => Promise<void>) =>
        it(title, async () => {
            project = ids.next()
            await body()
        })

    const release = (tag: string, overrides: Partial<NewRelease> = {}): NewRelease => {
        const version = parseVersion(tag, { scheme: 'semver' }) as ReleaseVersion

        return {
            id: ids.next(),
            orgId: org,
            projectId: project,
            releaseTypeId: 'web',
            tag,
            version,
            versionSort: versionSortKey(version, clock.now()),
            commitSha: '9f2c1ab4e',
            ref: 'refs/tags/' + tag,
            url: null,
            status: 'ready',
            source: 'api',
            fields: { artifact: 'app.aab', size: 42 },
            revision: 1,
            configRevisionId: configRevision,
            announcedBy: 'token:ci',
            readyAt: clock.now(),
            createdAt: clock.now(),
            ...overrides
        }
    }

    const cardJob = (releaseId: string): NewJob => ({
        id: ids.next(),
        orgId: org,
        type: 'notify.card',
        payload: { releaseId },
        runAt: clock.now(),
        dedupeKey: `notify.card:release:${releaseId}`,
        onDuplicate: 'skip'
    })

    const announced = { type: 'announced', actor: 'token:ci' } as const
    const create = (input: NewRelease, supersede = false) =>
        store.createRelease(input, {
            events: [announced],
            jobs: [cardJob(input.id)],
            supersede,
            ...(supersede && { cardSeed: ids.next() })
        })
    const jobsOf = async (releaseId: string) =>
        (await store.listJobs()).filter(
            (job) => (job.payload as { releaseId?: string }).releaseId === releaseId
        )
    const statusOf = async (id: string) => (await store.getRelease(scope, id))?.status
    /** What an update expects when it read the release just now. */
    const readNow = async (id: string) => ({
        rowVersion: ((await store.getRelease(scope, id)) as ReleaseRecord).rowVersion
    })

    /** A run of the release, left in `status`. */
    async function runOf(
        releaseId: string,
        status: 'created' | 'queued' | 'awaiting_approval' | 'succeeded'
    ) {
        const id = ids.next()

        await store.createRun({
            id,
            orgId: org,
            projectId: project,
            actionId: 'deploy',
            releaseId,
            environmentId: null,
            lockKey: null,
            envKey: null,
            envExclusive: false,
            status: status === 'queued' || status === 'succeeded' ? 'queued' : 'created',
            actorId: 'alice',
            source: 'web',
            now: clock.now()
        })

        if (status === 'awaiting_approval' || status === 'succeeded') {
            await store.transition({
                id,
                from: ['created', 'queued'],
                to: status,
                now: clock.now()
            })
        }

        return id
    }

    scenario('stores a release with its event and job, and reads it back as written', async () => {
        const input = release('web-v1.4.2')

        expect(await create(input)).toEqual({
            created: true,
            release: {
                ...input,
                supersededBy: null,
                buildAttempt: null,
                enrichedAt: null,
                authors: [],
                changes: [],
                changesCount: 0,
                buildUrl: null,
                updatedAt: input.createdAt,
                rowVersion: 1,
                buildPending: false
            }
        })
        expect(await store.findRelease(scope, project, 'web', 'web-v1.4.2')).toMatchObject({ id: input.id })
        expect(await store.findRelease(scope, project, 'mobile', 'web-v1.4.2')).toBeUndefined()
        expect(await store.listReleaseEvents(scope, input.id)).toEqual([
            expect.objectContaining({ type: 'announced', actor: 'token:ci', payload: {} })
        ])
        expect(await jobsOf(input.id)).toHaveLength(1)
    })

    scenario(
        'gives a second create of the same tag the first release, writing nothing of its own',
        async () => {
            const first = release('web-v1.0.0')
            const second = release('web-v1.0.0', { commitSha: 'abcdef1234' })

            await create(first)
            expect(await create(second)).toEqual({
                created: false,
                existing: expect.objectContaining({ id: first.id, commitSha: '9f2c1ab4e' })
            })
            expect(await store.listReleaseEvents(scope, first.id)).toHaveLength(1)
            expect(await store.listReleaseEvents(scope, second.id)).toEqual([])
            expect(await jobsOf(second.id)).toEqual([])
        }
    )

    scenario('supersedes older ready releases of its type that were never deployed (03 §7.7)', async () => {
        const old = release('web-v1.0.0')
        const deployed = release('web-v1.1.0')
        const failed = release('web-v1.2.0', { status: 'failed', readyAt: null })
        const otherType = release('mobile-v1.0.0', { releaseTypeId: 'mobile' })
        const newer = release('web-v3.0.0')
        const current = release('web-v2.0.0')

        for (const input of [old, deployed, failed, otherType, newer]) {
            await create(input)
        }

        await runOf(deployed.id, 'succeeded')
        await create(current, true)

        expect(await statusOf(old.id)).toBe('superseded')
        expect(await store.getRelease(scope, old.id)).toMatchObject({ supersededBy: current.id })
        expect(await store.listReleaseEvents(scope, old.id)).toEqual([
            expect.objectContaining({ type: 'announced' }),
            expect.objectContaining({
                type: 'superseded',
                actor: 'system',
                payload: { supersededBy: current.id }
            })
        ])
        // Deployed, not ready, another type, or a higher version: left alone.
        expect(await statusOf(deployed.id)).toBe('ready')
        expect(await statusOf(failed.id)).toBe('failed')
        expect(await statusOf(otherType.id)).toBe('ready')
        expect(await statusOf(newer.id)).toBe('ready')
        expect(await statusOf(current.id)).toBe('ready')
    })

    scenario('supersedes nothing when the type keeps old releases, or the release is not ready', async () => {
        const old = release('web-v1.0.0')

        await create(old)
        await create(release('web-v2.0.0'), false)
        await create(release('web-v3.0.0', { status: 'building', readyAt: null }), true)
        expect(await statusOf(old.id)).toBe('ready')
    })

    scenario('a losing create or update supersedes nothing', async () => {
        const old = release('web-v1.0.0')
        const current = release('web-v2.0.0')

        await create(old)
        await create(current)
        await create(release('web-v2.0.0'), true)
        expect(await statusOf(old.id)).toBe('ready')

        // Nor does a losing update of a ready release.
        const lost = await store.updateRelease(
            scope,
            { id: current.id, expected: { rowVersion: 99 }, set: {}, now: clock.now() },
            { events: [], jobs: [], supersede: true, cardSeed: ids.next() }
        )

        expect(lost).toBeUndefined()
        expect(await statusOf(old.id)).toBe('ready')
    })

    scenario('orders versions by bytes, whatever the database collation (10 §8.4)', async () => {
        // In semver and in byte order `B` < `a`; a linguistic collation puts `a` first.
        const upper = release('web-v1.0.0-B')
        const lower = release('web-v1.0.0-a')

        await create(upper)
        await create(lower, true)
        expect(await statusOf(upper.id)).toBe('superseded')
    })

    /** The release leaves ready, restoring what it superseded. */
    const fail = async (id: string) =>
        store.updateRelease(
            scope,
            { id, expected: await readNow(id), set: { status: 'failed' }, now: clock.now() },
            { events: [], jobs: [], restore: true, cardSeed: ids.next() }
        )

    scenario('restores what a release superseded when it leaves ready', async () => {
        const old = release('web-v1.0.0')
        const current = release('web-v2.0.0')

        await create(old)
        await create(current, true)
        expect(await statusOf(old.id)).toBe('superseded')
        // Ready, but older than what it would take over: no reason to keep the old one superseded.
        await create(release('web-v0.9.0'))

        expect(await fail(current.id)).toMatchObject({ status: 'failed' })
        expect(await store.getRelease(scope, old.id)).toMatchObject({ status: 'ready', supersededBy: null })
        expect((await store.listReleaseEvents(scope, old.id)).at(-1)).toMatchObject({
            type: 'restored',
            actor: 'system',
            payload: { wasSupersededBy: current.id, status: 'ready' }
        })
    })

    scenario('hands an undeployed release to a newer one that became ready after it', async () => {
        const old = release('web-v1.0.0')
        const deployed = release('web-v1.1.0')
        const current = release('web-v2.0.0')

        await create(old)
        await create(deployed)
        await create(current, true)
        clock.advance(1000)
        const newest = release('web-v3.0.0')

        await create(newest)
        await runOf(deployed.id, 'succeeded')
        await fail(current.id)

        expect(await store.getRelease(scope, old.id)).toMatchObject({
            status: 'superseded',
            supersededBy: newest.id
        })
        expect((await store.listReleaseEvents(scope, old.id)).at(-1)).toMatchObject({
            type: 'superseded',
            payload: { supersededBy: newest.id }
        })
        // Handed on, its card is refreshed too: it now points at another release (its own announce,
        // being superseded, being handed on).
        expect(await cardsOf(old.id)).toHaveLength(3)
        // Deployed since it was superseded: never superseded again (03 §7.7), so it comes back.
        expect(await store.getRelease(scope, deployed.id)).toMatchObject({
            status: 'ready',
            supersededBy: null
        })
        expect(await statusOf(newest.id)).toBe('ready')
    })

    scenario('restores a late hotfix whose newer line was ready before it', async () => {
        const newer = release('web-v2.0.0')

        await create(newer)
        clock.advance(1000)
        const hotfix = release('web-v1.0.0')

        await create(hotfix, true)
        clock.advance(1000)
        const next = release('web-v1.0.1')

        await create(next, true)
        expect(await statusOf(hotfix.id)).toBe('superseded')

        await fail(next.id)
        expect(await store.getRelease(scope, hotfix.id)).toMatchObject({
            status: 'ready',
            supersededBy: null
        })
        expect(await statusOf(newer.id)).toBe('ready')
    })

    scenario('supersedes an equal version announced earlier, such as another build of 1.4.2', async () => {
        const first = release('web-v1.4.2+100')

        await create(first)
        clock.advance(1000)
        const second = release('web-v1.4.2+101')

        expect(second.versionSort).toBe(first.versionSort)
        await create(second, true)
        expect(await store.getRelease(scope, first.id)).toMatchObject({
            status: 'superseded',
            supersededBy: second.id
        })

        // The earlier build announced again does not take the place of the later one.
        clock.advance(1000)
        await store.updateRelease(
            scope,
            {
                id: first.id,
                expected: await readNow(first.id),
                set: { status: 'ready', supersededBy: null },
                now: clock.now()
            },
            { events: [], jobs: [], supersede: true, cardSeed: ids.next() }
        )
        expect(await statusOf(second.id)).toBe('ready')
    })

    scenario('a losing update, or one that stays ready, restores nothing', async () => {
        const old = release('web-v1.0.0')
        const current = release('web-v2.0.0')

        await create(old)
        await create(current, true)
        const events = await store.listReleaseEvents(scope, old.id)

        await store.updateRelease(
            scope,
            {
                id: current.id,
                expected: { rowVersion: 99 },
                set: { status: 'failed' },
                now: clock.now()
            },
            { events: [], jobs: [], restore: true, cardSeed: ids.next() }
        )
        await store.updateRelease(
            scope,
            {
                id: current.id,
                expected: await readNow(current.id),
                set: { revision: 2 },
                now: clock.now()
            },
            { events: [], jobs: [], restore: true, cardSeed: ids.next() }
        )
        expect(await store.getRelease(scope, old.id)).toMatchObject({
            status: 'superseded',
            supersededBy: current.id
        })
        expect(await store.listReleaseEvents(scope, old.id)).toEqual(events)

        // Not ready any more, but a losing write still restores nothing.
        await store.updateRelease(
            scope,
            {
                id: current.id,
                expected: await readNow(current.id),
                set: { status: 'failed' },
                now: clock.now()
            },
            { events: [], jobs: [] }
        )
        await store.updateRelease(
            scope,
            { id: current.id, expected: { rowVersion: 99 }, set: {}, now: clock.now() },
            { events: [], jobs: [], restore: true, cardSeed: ids.next() }
        )
        expect(await statusOf(old.id)).toBe('superseded')
    })

    scenario('clears superseded_by when a change says so', async () => {
        const old = release('web-v1.0.0')

        await create(old)
        await create(release('web-v2.0.0'), true)
        expect(
            await store.updateRelease(
                scope,
                {
                    id: old.id,
                    expected: await readNow(old.id),
                    set: { status: 'failed', supersededBy: null },
                    now: clock.now()
                },
                { events: [], jobs: [] }
            )
        ).toMatchObject({ status: 'failed', supersededBy: null })
    })

    const cardsOf = async (releaseId: string) =>
        (await jobsOf(releaseId)).filter((job) => job.type === RELEASE_CARD_JOB)

    scenario('queues a card for each release it supersedes or restores, and none for the rest', async () => {
        const old = release('web-v1.0.0')
        const current = release('web-v2.0.0')
        const bystander = release('mobile-v1.0.0', { releaseTypeId: 'mobile' })

        await store.createRelease(old, { events: [], jobs: [] })
        await store.createRelease(bystander, { events: [], jobs: [] })
        await store.createRelease(current, { events: [], jobs: [], supersede: true, cardSeed: ids.next() })
        expect(await cardsOf(old.id)).toEqual([expect.objectContaining({ payload: { releaseId: old.id } })])

        await fail(current.id)
        expect(await cardsOf(old.id)).toHaveLength(2)
        // Ids from the write's seed, ending in the id of the event the write gave the release.
        const events = await store.listReleaseEvents(scope, old.id)
        const hex = (id: number) => id.toString(16).padStart(12, '0')

        expect((await cardsOf(old.id)).map((job) => job.id.slice(24)).sort()).toEqual(
            events
                .filter((event) => event.type !== 'announced')
                .map((event) => hex(event.id))
                .sort()
        )
        expect(await cardsOf(bystander.id)).toEqual([])
        // The written release's own card is the caller's job, not the store's.
        expect(await cardsOf(current.id)).toEqual([])
    })

    scenario('restores a superseded release whose rebuild is still running as building', async () => {
        const old = release('web-v1.0.0')
        const current = release('web-v2.0.0')

        await create(old)
        await create(current, true)
        // Rebuilt while superseded, and not finished: no ready build to give back.
        await store.updateRelease(
            scope,
            {
                id: old.id,
                expected: await readNow(old.id),
                set: { revision: 2, commitSha: 'abcdef1234', buildPending: true },
                now: clock.now()
            },
            { events: [], jobs: [] }
        )
        await fail(current.id)
        // Building again, but it remembers what took its place, so its ready announce can go back behind it.
        expect(await store.getRelease(scope, old.id)).toMatchObject({
            status: 'building',
            supersededBy: current.id,
            buildPending: false
        })
    })

    scenario('orders releases of two version schemes by when they were announced', async () => {
        const semver = release('web-v9.9.9')

        await create(semver)
        clock.advance(1000)
        const calver = release('web-2027.1.1', {
            version: { scheme: 'calver', raw: '2027.01.01', prerelease: [], build: [], parts: [2027, 1, 1] },
            versionSort: 'c:0000002027.0000000001.0000000001'
        })

        await create(calver, true)
        expect(await store.getRelease(scope, semver.id)).toMatchObject({
            status: 'superseded',
            supersededBy: calver.id
        })
    })

    scenario('keeps the authors of a release, and changes them when told', async () => {
        const authors = [{ name: 'Ann “Lee” 😀', login: 'ann', commits: 3 }]
        const told = release('v1.0.0', { authors })
        const untold = release('v1.1.0')

        await create(told)
        await create(untold)
        expect((await store.getRelease(scope, told.id))?.authors).toEqual(authors)
        expect((await store.getRelease(scope, untold.id))?.authors).toEqual([])

        const next = [{ name: 'Bo', login: null, commits: 0 }]
        const written = await store.updateRelease(
            scope,
            { id: told.id, expected: await readNow(told.id), set: { authors: next }, now: clock.now() },
            { events: [], jobs: [] }
        )

        expect(written?.authors).toEqual(next)

        const cleared = await store.updateRelease(
            scope,
            { id: told.id, expected: await readNow(told.id), set: { authors: [] }, now: clock.now() },
            { events: [], jobs: [] }
        )

        expect(cleared?.authors).toEqual([])
    })

    const change = (message: string, overrides: Partial<KeptChange> = {}): KeptChange => ({
        sha: '',
        message,
        authorName: null,
        authorLogin: null,
        prNumber: null,
        prUrl: null,
        issueKeys: [],
        committedAt: null,
        ...overrides
    })
    const rewrite = async (id: string, set: ReleaseChanges, expected?: { rowVersion: number }) =>
        store.updateRelease(
            scope,
            { id, expected: expected ?? (await readNow(id)), set, now: clock.now() },
            { events: [], jobs: [] }
        )

    scenario('keeps the changes and the build link of a release, in the order given', async () => {
        const changes = [
            change('feat: “quoted” 😀', {
                sha: 'abcdef0123',
                authorName: 'Ann',
                authorLogin: 'ann',
                prNumber: 12,
                prUrl: 'https://git.acme.test/web/pull/12',
                issueKeys: ['WEB-2', 'WEB-1'],
                committedAt: new Date('2026-12-01T03:04:05.678Z')
            }),
            change('fix: bare')
        ]
        const buildUrl = 'https://ci.acme.test/runs/1'
        const told = release('v1.0.0', { changes, changesCount: 7, buildUrl })
        const untold = release('v1.1.0')

        await create(told)
        await create(untold)

        const kept = { changes, changesCount: 7, buildUrl }

        expect(await store.getRelease(scope, told.id)).toMatchObject(kept)
        expect(await store.findRelease(scope, project, 'web', 'v1.0.0')).toMatchObject(kept)
        expect(await store.getRelease(scope, untold.id)).toMatchObject({
            changes: [],
            changesCount: 0,
            buildUrl: null
        })

        const listed = await store.listReleases(scope, { projectId: project, limit: 10 })

        expect(listed.find((row) => row.id === told.id)).toMatchObject({ changesCount: 7, buildUrl })
        expect(listed.flatMap(Object.keys)).not.toContain('changes')
    })

    scenario('reads a release without its change list where only its summary is asked for', async () => {
        const told = release('v1.0.0', { changes: [change('one')], changesCount: 1 })

        await create(told)

        const { changes: _changes, ...summary } = (await store.getRelease(scope, told.id)) as ReleaseRecord

        expect(await store.getReleaseSummary(scope, told.id)).toEqual(summary)
        expect(await store.getReleaseSummary({ orgId: ids.next() }, told.id)).toBeUndefined()
        expect(await store.getReleaseSummary(scope, 'nope')).toBeUndefined()
    })

    scenario('replaces the list whole, and only by a write that is taken', async () => {
        const told = release('v1.0.0', { changes: [change('one'), change('two')], changesCount: 2 })

        await create(told)

        const before = await readNow(told.id)
        const written = await rewrite(told.id, { changes: [change('three')], changesCount: 1 })

        expect(written).toMatchObject({ changes: [change('three')], changesCount: 1 })
        // Read before the write above: it loses, and its list with it.
        expect(await rewrite(told.id, { changes: [change('late')], changesCount: 1 }, before)).toBeUndefined()
        expect((await rewrite(told.id, { url: 'https://acme.test' }))?.changes).toEqual([change('three')])

        // Another announce that made the same tag first: this one writes no row.
        await create({ ...release('v1.0.0'), changes: [change('second')], changesCount: 1 })
        expect((await store.getRelease(scope, told.id))?.changes).toEqual([change('three')])

        expect(await rewrite(told.id, { changes: [], changesCount: 0 })).toMatchObject({
            changes: [],
            changesCount: 0
        })
    })

    // The first and last years a change may name, and one that other time zones print with seconds.
    const times = ['0001-01-01T00:00:00.000Z', '1800-01-01T12:00:00.123Z', '9999-12-31T23:59:59.999Z']
    const dated = times.map((at) => change(at, { committedAt: new Date(at) }))

    scenario('reads the times of its changes as they were written', async () => {
        const told = release('v1.0.0', { changes: dated, changesCount: dated.length })

        await create(told)
        expect((await store.getRelease(scope, told.id))?.changes).toEqual(dated)
    })

    scenario('keeps one external result of each report, for a release of the organization', async () => {
        const kept = release('v1.0.0')
        await create(kept)
        const other = release('v2.0.0')
        await create(other)
        const actor = 'system:legacy_shim'
        const result = {
            report: 'r-1',
            status: 'failed' as const,
            requestedBy: 'sam',
            runUrl: 'https://ci.acme.example/1',
            title: 'Deploy',
            note: 'บรรทัดแรก\n"สอง"'
        }
        const add = (of = kept.id, what: ExternalResult = result, by = scope, takenSince = new Date(0)) =>
            store.addExternalResult(by, of, what, actor, clock.now(), takenSince)

        expect((await Promise.all([add(), add()])).sort()).toEqual([false, true])
        expect(await add()).toBe(false)
        expect(await add(kept.id, { report: 'r-2', status: 'succeeded' })).toBe(true)
        expect(await add(other.id)).toBe(true)
        expect(await add(kept.id, { ...result, report: 'r-3' }, { orgId: ids.next() })).toBe(false)
        expect(await add(ids.next())).toBe(false)
        expect(await add('no-release')).toBe(false)
        // Taken then or later is this report; taken before is another, which is written beside it.
        expect(await add(other.id, result, scope, clock.now())).toBe(false)
        expect(await add(other.id, result, scope, new Date(clock.now().getTime() + 1))).toBe(true)

        const events = await store.listReleaseEvents(scope, kept.id)
        expect(events.slice(1)).toMatchObject([
            { type: 'external_result', actor, createdAt: clock.now() },
            { type: 'external_result', actor }
        ])
        expect(events.slice(1).map(({ payload }) => payload)).toEqual([
            result,
            { report: 'r-2', status: 'succeeded' }
        ])
    })

    describe.runIf(dialect === 'postgres')('in a session of another time zone', () => {
        const sessions = lockWaits(() => (store.authDatabase.db as PgDb).$client)

        it.each(['America/New_York', 'Asia/Bangkok'])('reads the times as written, in %s', async (zone) => {
            project = ids.next()
            const told = release('web-v1.0.0', { changes: dated, changesCount: dated.length })
            const session = await sessions.connect()

            await session.client.query(`SET TIME ZONE '${zone}'`)
            await create(told)
            expect((await createPgReleaseStore(session.db).getRelease(scope, told.id))?.changes).toEqual(
                dated
            )
        })
    })

    scenario('takes as long a list as is kept', async () => {
        const changes = Array.from({ length: MAX_CHANGES }, (_, at) => change(`change ${at}`))
        const told = release('v1.0.0', { changes, changesCount: MAX_CHANGES })

        await create(told)
        expect((await store.getRelease(scope, told.id))?.changes).toEqual(changes)
        expect((await rewrite(told.id, { changes: changes.toReversed() }))?.changes).toEqual(
            changes.toReversed()
        )
    })

    it('refuses ids that are not UUIDs on every dialect', async () => {
        await expect(
            store.createRelease(release('web-v1.0.0', { projectId: 'proj-1' }), { events: [], jobs: [] })
        ).rejects.toThrow(/UUIDs for projectId: got proj-1/)
    })

    scenario('only restores, handing nothing on, when the type does not supersede', async () => {
        const old = release('web-v1.0.0')
        const current = release('web-v2.0.0')

        await create(old)
        await create(current, true)
        clock.advance(1000)
        await create(release('web-v3.0.0'))
        await store.updateRelease(
            scope,
            {
                id: current.id,
                expected: await readNow(current.id),
                set: { status: 'failed' },
                now: clock.now()
            },
            { events: [], jobs: [], restore: true, restoreRepoints: false, cardSeed: ids.next() }
        )
        expect(await store.getRelease(scope, old.id)).toMatchObject({ status: 'ready', supersededBy: null })
    })

    scenario('hands a release on to the next one of its own scheme before one of another', async () => {
        const old = release('web-v1.0.0')
        const current = release('web-v2.0.0')

        await create(old)
        await create(current, true)
        clock.advance(1000)
        const calver = release('web-2027.1.1', {
            version: { scheme: 'calver', raw: '2027.1.1', prerelease: [], build: [], parts: [2027, 1, 1] },
            versionSort: 'c:0000002027.0000000001.0000000001'
        })
        const semver = release('web-v3.0.0')

        await create(calver)
        await create(semver)
        await fail(current.id)
        expect(await store.getRelease(scope, old.id)).toMatchObject({
            status: 'superseded',
            supersededBy: semver.id
        })
    })

    scenario(
        'refuses a write that supersedes or restores without a card seed, before anything else',
        async () => {
            const input = release('web-v1.0.0')

            await create(input)
            // The tag is taken, so nothing would be written: the write is still refused, on every dialect.
            await expect(
                store.createRelease(release('web-v1.0.0'), { events: [], jobs: [], supersede: true })
            ).rejects.toThrow(/cardSeed/)
            await expect(
                store.updateRelease(
                    scope,
                    { id: input.id, expected: { rowVersion: 99 }, set: {}, now: clock.now() },
                    { events: [], jobs: [], restore: true }
                )
            ).rejects.toThrow(/cardSeed/)
        }
    )

    scenario('keeps each organization to its own releases (10 §17)', async () => {
        const input = release('web-v1.0.0')
        const other = { orgId: ids.next() }

        await create(input)
        expect(await store.getRelease(other, input.id)).toBeUndefined()
        expect(await store.findRelease(other, project, 'web', 'web-v1.0.0')).toBeUndefined()
        expect(await store.listReleaseEvents(other, input.id)).toEqual([])
        expect(
            await store.updateRelease(
                other,
                {
                    id: input.id,
                    expected: await readNow(input.id),
                    set: { status: 'failed' },
                    now: clock.now()
                },
                { events: [], jobs: [] }
            )
        ).toBeUndefined()
        expect(await statusOf(input.id)).toBe('ready')
    })

    scenario('counts every write to a release, so an update that read it before loses', async () => {
        const old = release('web-v1.0.0')
        const stale = await (async () => {
            await create(old)
            return readNow(old.id)
        })()

        // Superseding it is a write too.
        await create(release('web-v2.0.0'), true)
        expect(await readNow(old.id)).toEqual({ rowVersion: stale.rowVersion + 1 })
        expect(
            await store.updateRelease(
                scope,
                { id: old.id, expected: stale, set: { url: 'https://ci.example.com/1' }, now: clock.now() },
                { events: [], jobs: [] }
            )
        ).toBeUndefined()
    })

    scenario('expires waiting runs with the reason the release gives', async () => {
        const input = release('web-v1.0.0')

        await create(input)
        const waiting = await runOf(input.id, 'awaiting_approval')

        const failed = await store.updateRelease(
            scope,
            {
                id: input.id,
                expected: await readNow(input.id),
                set: { status: 'failed' },
                expireOpenRuns: 'release_failed',
                now: clock.now()
            },
            { events: [], jobs: [] }
        )
        expect(failed?.expired).toEqual([waiting])
        expect(await store.listRunEvents(waiting)).toContainEqual(
            expect.objectContaining({
                toStatus: 'expired',
                payload: { reason: 'release_failed', releaseRevision: 1 }
            })
        )
    })

    scenario('updates only from the row version it read, with its side effects', async () => {
        const input = release('web-v1.0.0')

        await create(input)
        const write = {
            events: [{ type: 'reannounced', actor: 'token:ci' } as const],
            jobs: [cardJob(input.id)]
        }
        const stale = await store.updateRelease(
            scope,
            {
                id: input.id,
                expected: { rowVersion: 99 },
                set: { revision: 2 },
                now: clock.now()
            },
            write
        )

        expect(stale).toBeUndefined()
        expect(await store.listReleaseEvents(scope, input.id)).toHaveLength(1)

        clock.advance(1000)
        const updated = await store.updateRelease(
            scope,
            {
                id: input.id,
                expected: await readNow(input.id),
                set: {
                    revision: 2,
                    commitSha: 'abcdef1234',
                    fields: { artifact: 'app-2.aab' },
                    enrichedAt: null,
                    readyAt: clock.now()
                },
                now: clock.now()
            },
            write
        )

        expect(updated).toMatchObject({
            revision: 2,
            commitSha: 'abcdef1234',
            fields: { artifact: 'app-2.aab' },
            tag: 'web-v1.0.0',
            readyAt: clock.now(),
            updatedAt: clock.now(),
            createdAt: input.createdAt
        })
        expect((await store.listReleaseEvents(scope, input.id)).map((event) => event.type)).toEqual([
            'announced',
            'reannounced'
        ])
        // The pending card job is still open, so the second one is skipped rather than failing the write.
        expect(await jobsOf(input.id)).toHaveLength(1)
    })

    scenario('expires the runs a re-announce leaves behind, and only those (10 §14)', async () => {
        const input = release('web-v1.0.0')
        const other = release('web-v1.1.0')

        await create(input)
        await create(other)
        const created = await runOf(input.id, 'created')
        const waiting = await runOf(input.id, 'awaiting_approval')
        const queued = await runOf(input.id, 'queued')
        const elsewhere = await runOf(other.id, 'created')
        const update = {
            id: input.id,
            set: { revision: 2, commitSha: 'abcdef1234' },
            expireOpenRuns: 'release_changed' as const,
            now: clock.now()
        }

        // A losing update expires nothing.
        await store.updateRelease(
            scope,
            { ...update, expected: { rowVersion: 99 } },
            { events: [], jobs: [] }
        )
        expect((await store.getRun(created))?.status).toBe('created')

        const updated = await store.updateRelease(
            scope,
            { ...update, expected: await readNow(input.id) },
            { events: [], jobs: [] }
        )

        expect(updated?.expired?.toSorted()).toEqual([created, waiting].toSorted())
        expect((await store.getRun(created))?.status).toBe('expired')
        expect((await store.getRun(waiting))?.status).toBe('expired')
        expect((await store.getRun(queued))?.status).toBe('queued')
        expect((await store.getRun(elsewhere))?.status).toBe('created')
        expect(await store.listRunEvents(waiting)).toContainEqual(
            expect.objectContaining({
                type: 'status_changed',
                fromStatus: 'awaiting_approval',
                toStatus: 'expired',
                actor: 'system',
                payload: { reason: 'release_changed', releaseRevision: 2 }
            })
        )
        // An expired run no longer holds its lock or version.
        expect((await store.getRun(created))?.version).toBe(2)
    })

    scenario(
        'keeps a release that failed behind the newer one when it is ready again (03 D-03.26)',
        async () => {
            const web = {
                id: 'web',
                name: 'Web',
                detection: { sources: [{ kind: 'api', conclusion: ['success'] }] },
                matching: { tagPattern: { syntax: 'glob', value: 'web-v*' }, branches: [], paths: [] },
                version: { scheme: 'semver' },
                fields: [],
                lifecycle: { supersede: true, readyOn: 'announce', reannounce: 'update' }
            } as unknown as ReleaseType
            const announce = (tag: string, status: 'ready' | 'failed' = 'ready') =>
                announceRelease(
                    { releases: store, clock, ids },
                    {
                        orgId: org,
                        projectId: project,
                        configRevisionId: configRevision,
                        releaseTypes: [web],
                        source: { kind: 'api' },
                        tag,
                        commitSha: '9f2c1ab4e',
                        status,
                        payload: {},
                        actor: 'token:ci'
                    }
                )
            const statusOfTag = async (tag: string) =>
                (await store.findRelease(scope, project, 'web', tag))?.status

            await announce('web-v1.0.0')
            clock.advance(1000)
            await announce('web-v2.0.0')
            await announce('web-v1.0.0', 'failed')
            expect(await announce('web-v1.0.0')).toMatchObject({
                ok: true,
                release: { status: 'superseded' }
            })
            expect(await statusOfTag('web-v2.0.0')).toBe('ready')

            // With the newer one gone, the same announce leaves it ready and superseded by nothing.
            await announce('web-v1.0.0', 'failed')
            await announce('web-v2.0.0', 'failed')
            expect(await announce('web-v1.0.0')).toMatchObject({
                ok: true,
                release: { status: 'ready', supersededBy: null }
            })
        }
    )

    /** Announces a web release through core, the way the API will, on the clock moved a second on. */
    const announceWeb = (
        tag: string,
        status: 'ready' | 'failed' | 'building' = 'ready',
        commitSha = '9f2c1ab4e'
    ) => {
        clock.advance(1000)

        return announceRelease(
            { releases: store, clock, ids },
            {
                orgId: org,
                projectId: project,
                configRevisionId: configRevision,
                releaseTypes: [
                    {
                        id: 'web',
                        name: 'Web',
                        detection: { sources: [{ kind: 'api', conclusion: ['success'] }] },
                        matching: {
                            tagPattern: { syntax: 'glob', value: 'web-v*' },
                            branches: [],
                            paths: []
                        },
                        version: { scheme: 'semver' },
                        fields: [],
                        lifecycle: { supersede: true, readyOn: 'announce', reannounce: 'update' }
                    } as unknown as ReleaseType
                ],
                source: { kind: 'api' },
                tag,
                commitSha,
                status,
                payload: {},
                actor: 'token:ci'
            }
        )
    }
    const statusOfWeb = async (tag: string) => (await store.findRelease(scope, project, 'web', tag))?.status

    scenario('does not give an old release back its place through a fail-and-ready cycle', async () => {
        await announceWeb('web-v1.0.0')
        await announceWeb('web-v2.0.0')
        await announceWeb('web-v1.5.0')
        await announceWeb('web-v1.0.0', 'failed')
        expect(await announceWeb('web-v1.0.0')).toMatchObject({ release: { status: 'superseded' } })

        await announceWeb('web-v1.5.0', 'failed')
        expect(await statusOfWeb('web-v1.0.0')).toBe('superseded')
        expect(await statusOfWeb('web-v2.0.0')).toBe('ready')
    })

    scenario(
        'does not give a release back its place through a pending rebuild restored to building',
        async () => {
            await announceWeb('web-v1.0.0')
            await announceWeb('web-v2.0.0')
            await announceWeb('web-v1.0.0', 'building', 'bbbbbbb1')
            await announceWeb('web-v2.0.0', 'failed')
            expect(await statusOfWeb('web-v1.0.0')).toBe('building')

            await announceWeb('web-v2.0.0')
            expect(await announceWeb('web-v1.0.0', 'ready', 'bbbbbbb1')).toMatchObject({
                release: { status: 'superseded' }
            })
            expect(await statusOfWeb('web-v2.0.0')).toBe('ready')
        }
    )

    scenario('hands back what a release restored to building superseded when it fails', async () => {
        await announceWeb('web-v1.0.0')
        await announceWeb('web-v1.1.0')
        await announceWeb('web-v2.0.0')
        await announceWeb('web-v1.1.0', 'building', 'bbbbbbb1')
        await announceWeb('web-v2.0.0', 'failed')
        expect(await statusOfWeb('web-v1.1.0')).toBe('building')

        await announceWeb('web-v1.1.0', 'failed', 'bbbbbbb1')
        expect(await statusOfWeb('web-v1.0.0')).toBe('ready')
    })

    scenario(
        'gives back, down the chain, what each release restored to building superseded (03 D-03.32)',
        async () => {
            await announceWeb('web-v0.9.0')
            await announceWeb('web-v1.0.0')
            await announceWeb('web-v1.1.0')
            await announceWeb('web-v1.0.0', 'building', 'aaaaaaa1')
            await announceWeb('web-v1.2.0')
            await announceWeb('web-v1.1.0', 'building', 'bbbbbbb1')
            expect(await statusOfWeb('web-v0.9.0')).toBe('superseded')

            await announceWeb('web-v1.2.0', 'failed')
            expect(await statusOfWeb('web-v1.1.0')).toBe('building')
            expect(await statusOfWeb('web-v1.0.0')).toBe('building')
            expect(await statusOfWeb('web-v0.9.0')).toBe('ready')

            const old = await store.findRelease(scope, project, 'web', 'web-v0.9.0')
            const rebuilt = await store.findRelease(scope, project, 'web', 'web-v1.0.0')

            expect((await store.listReleaseEvents(scope, old?.id as string)).at(-1)).toMatchObject({
                type: 'restored',
                payload: { wasSupersededBy: rebuilt?.id, status: 'ready' }
            })
            expect((await store.listReleaseEvents(scope, rebuilt?.id as string)).at(-1)).toMatchObject({
                type: 'restored',
                payload: { status: 'building' }
            })
        }
    )

    scenario(
        'does not put a release behind one that was ready before it, when it is ready again',
        async () => {
            await announceWeb('web-v1.2.0')
            await announceWeb('web-v1.0.0')
            await announceWeb('web-v1.1.0')
            expect(await statusOfWeb('web-v1.0.0')).toBe('superseded')

            await announceWeb('web-v1.0.0', 'failed')
            await announceWeb('web-v1.1.0', 'failed')
            await announceWeb('web-v1.0.0')
            // 1.2.0 was ready before 1.0.0 first was, so it never took 1.0.0's place: as a restore would leave it.
            expect(await statusOfWeb('web-v1.0.0')).toBe('ready')
        }
    )

    scenario(
        'keeps the time a release was first ready through a rebuild after it lost its place',
        async () => {
            await announceWeb('web-v1.0.0')
            await announceWeb('web-v2.0.0')
            await announceWeb('web-v1.0.0', 'failed')
            await announceWeb('web-v1.5.0')
            await announceWeb('web-v1.0.0', 'building', 'bbbbbbb1')
            expect(await announceWeb('web-v1.0.0', 'ready', 'bbbbbbb1')).toMatchObject({
                release: { status: 'superseded' }
            })

            await announceWeb('web-v1.5.0', 'failed')
            expect(await statusOfWeb('web-v1.0.0')).toBe('superseded')
            expect(await statusOfWeb('web-v2.0.0')).toBe('ready')
        }
    )

    scenario('keeps a pending rebuild pending when a restore hands the release to a newer one', async () => {
        const old = release('web-v1.0.0')
        const current = release('web-v2.0.0')

        await create(old)
        await create(current, true)
        await store.updateRelease(
            scope,
            {
                id: old.id,
                expected: await readNow(old.id),
                set: { revision: 2, commitSha: 'abcdef1234', buildPending: true },
                now: clock.now()
            },
            { events: [], jobs: [] }
        )
        clock.advance(1000)
        const newest = release('web-v3.0.0')

        await create(newest)
        await fail(current.id)
        expect(await store.getRelease(scope, old.id)).toMatchObject({
            status: 'superseded',
            supersededBy: newest.id,
            buildPending: true
        })
    })

    scenario('announces through core end to end: create, unchanged, then a new revision', async () => {
        const web = {
            id: 'web',
            name: 'Web',
            detection: { sources: [{ kind: 'api', conclusion: ['success'] }] },
            matching: { tagPattern: { syntax: 'glob', value: 'web-v*' }, branches: [], paths: [] },
            version: { scheme: 'semver' },
            fields: [],
            lifecycle: { supersede: true, readyOn: 'announce', reannounce: 'update' }
        } as unknown as ReleaseType
        const announce = (commitSha: string) =>
            announceRelease(
                { releases: store, clock, ids },
                {
                    orgId: org,
                    projectId: project,
                    configRevisionId: configRevision,
                    releaseTypes: [web],
                    source: { kind: 'api' },
                    tag: 'web-v1.0.0',
                    commitSha,
                    payload: {},
                    actor: 'token:ci'
                }
            )

        expect(await announce('9f2c1ab4e')).toMatchObject({ ok: true, outcome: 'created' })
        expect(await announce('9f2c1ab4e')).toMatchObject({ ok: true, outcome: 'unchanged' })
        const result = await announce('abcdef1234')

        expect(result).toMatchObject({ ok: true, outcome: 'reannounced', release: { revision: 2 } })
        const id = (result as { release: { id: string } }).release.id

        expect((await store.listReleaseEvents(scope, id)).map((event) => event.type)).toEqual([
            'announced',
            'reannounced'
        ])
        // A card for each write that changed the release.
        expect((await jobsOf(id)).map((job) => job.type)).toEqual(['notify.card', 'notify.card'])
    })

    scenario(
        'lists a project’s releases newest first, by page, type, status and part of the tag',
        async () => {
            const at = clock.now()
            // Two share a creation time: the id decides between them, the same on every dialect.
            const [a, b] = [ids.next(), ids.next()].sort()
            const made = [
                release('web-v1.0.0', { createdAt: new Date(at.getTime() - 3000) }),
                release('web-v1.1.0', {
                    createdAt: new Date(at.getTime() - 2000),
                    status: 'failed',
                    readyAt: null
                }),
                release('Web-V1.2.0', { id: a as string, createdAt: at }),
                release('web-v1.3.0', { id: b as string, createdAt: at }),
                release('api-v1.0.0', { releaseTypeId: 'api', createdAt: new Date(at.getTime() - 1000) })
            ]

            for (const input of made) {
                await create(input)
            }

            // Another project's and another organization's are never listed.
            await create({ ...release('web-v9.0.0'), projectId: ids.next() })
            await create({ ...release('web-v9.1.0'), orgId: ids.next() })

            const tags = (rows: ReleaseSummary[]) => rows.map((row) => row.tag)
            const all = await store.listReleases(scope, { projectId: project, limit: 10 })

            expect(tags(all)).toEqual(['web-v1.3.0', 'Web-V1.2.0', 'api-v1.0.0', 'web-v1.1.0', 'web-v1.0.0'])
            const { changes: _list, ...single } = (await store.getRelease(
                scope,
                b as string
            )) as ReleaseRecord

            expect(all[0]).toEqual(single)

            // The latest of some types, whole, in one read.
            const latest = (releaseTypeIds: string[], limit: number) =>
                store.listLatestReleases(scope, { projectId: project, releaseTypeIds, limit })
            const whole = await latest(['web'], 3)

            expect(tags(whole)).toEqual(['web-v1.3.0', 'Web-V1.2.0', 'web-v1.1.0'])
            expect(whole[0]).toEqual(await store.getRelease(scope, b as string))
            expect(tags(await latest(['api', 'none'], 10))).toEqual(['api-v1.0.0'])
            expect(await latest([], 10)).toEqual([])

            // A release a page: every page boundary, the one between the two of the same time included.
            const walked: ReleaseSummary[] = []

            for (let page = 0; page <= all.length; page += 1) {
                const last = walked.at(-1)
                const [next] = await store.listReleases(scope, {
                    projectId: project,
                    limit: 1,
                    ...(last && { after: { createdAt: last.createdAt, id: last.id } })
                })

                if (next) {
                    walked.push(next)
                }
            }

            expect(tags(walked)).toEqual(tags(all))

            // An id in capitals is the same position, as Postgres compares uuids; one that is no id finds
            // nothing, rather than what text order would give.
            const tied = { createdAt: at, id: (b as string).toUpperCase() }
            expect(
                tags(await store.listReleases(scope, { projectId: project, limit: 10, after: tied }))
            ).toEqual(tags(all).slice(1))
            expect(
                await store.listReleases(scope, {
                    projectId: project,
                    limit: 10,
                    after: { createdAt: at, id: 'zzz' }
                })
            ).toEqual([])
            expect(
                tags(await store.listReleases(scope, { projectId: project, releaseTypeId: 'web', limit: 10 }))
            ).toEqual(['web-v1.3.0', 'Web-V1.2.0', 'web-v1.1.0', 'web-v1.0.0'])
            expect(
                tags(await store.listReleases(scope, { projectId: project, statuses: ['failed'], limit: 10 }))
            ).toEqual(['web-v1.1.0'])
            expect(
                tags(await store.listReleases(scope, { projectId: project, search: 'WEB-v1.2', limit: 10 }))
            ).toEqual(['Web-V1.2.0'])
            // Characters a LIKE pattern would read are matched as written.
            expect(await store.listReleases(scope, { projectId: project, search: '%', limit: 10 })).toEqual(
                []
            )
            expect(
                await store.listReleases(scope, { projectId: project, search: 'v1_2', limit: 10 })
            ).toEqual([])
        }
    )

    scenario('says when a release came to have its status and revision, past other writes', async () => {
        const input = release('web-v1.0.0')
        await create(input)
        const announcedAt = clock.now()
        const write = async (type: 'enriched' | 'fields_updated' | 'reannounced' | 'failed' | 'restored') => {
            clock.advance(1000)
            await store.updateRelease(
                scope,
                { id: input.id, expected: await readNow(input.id), set: {}, now: clock.now() },
                { events: [{ type, actor: 'token:ci' }], jobs: [] }
            )
            return clock.now()
        }

        await write('enriched')
        await write('fields_updated')
        expect(await store.getReleaseNewsAt(scope, input.id)).toEqual(announcedAt)
        for (const type of ['reannounced', 'failed', 'restored'] as const) {
            const at = await write(type)
            await write('enriched')
            expect(await store.getReleaseNewsAt(scope, input.id)).toEqual(at)
        }
        expect(await store.getReleaseNewsAt({ orgId: ids.next() }, input.id)).toBeUndefined()
        expect(await store.getReleaseNewsAt(scope, 'nope')).toBeUndefined()
    })

    scenario('lists only the latest events of a release when asked, oldest first', async () => {
        const input = release('web-v1.0.0')

        await create(input)

        for (const type of ['reannounced', 'enriched', 'failed'] as const) {
            clock.advance(1000)
            await store.updateRelease(
                scope,
                { id: input.id, expected: await readNow(input.id), set: {}, now: clock.now() },
                { events: [{ type, actor: 'token:ci' }], jobs: [] }
            )
        }

        const events = await store.listReleaseEvents(scope, input.id)
        const latest = await store.listReleaseEvents(scope, input.id, { last: 2 })

        expect(events.map((event) => event.type)).toEqual(['announced', 'reannounced', 'enriched', 'failed'])
        expect(latest).toEqual(events.slice(2))
    })

    describe.runIf(dialect === 'postgres')('under a repeatable read default', () => {
        const locks = lockWaits(() => (store.authDatabase.db as PgDb).$client)
        const writers = ['createRelease', 'updateRelease'] as const
        const nothing = { events: [], jobs: [] }

        /** A connection holding the project's run lock, and a release store whose session would not. */
        async function contend() {
            const holder = await locks.connect()
            const writer = await locks.connect('repeatable read')
            await locks.holdRunLock(holder, project)
            return { holder, writer, releases: createPgReleaseStore(writer.db) }
        }

        const insert = (db: PgDb, input: NewRelease) =>
            db.insert(releaseTable).values({ ...input, updatedAt: input.createdAt })

        it.each(writers)('%s decides from what committed while it waited', async (method) => {
            project = ids.next()
            const deployed = release('web-v1.0.0')
            const late = release('web-v1.1.0')
            const building = method === 'updateRelease'
            const current = release('web-v2.0.0', building ? { status: 'building', readyAt: null } : {})
            await create(deployed)
            if (building) await create(current)
            // A status the writer does not lock runs in, so no serialization error hides a stale read.
            const runId = await runOf(deployed.id, 'created')
            const { holder, writer, releases } = await contend()
            const supersede = { ...nothing, supersede: true, cardSeed: ids.next() }
            const ready = { status: 'ready', readyAt: clock.now() } as const
            const update = { id: current.id, expected: { rowVersion: 1 }, set: ready, now: clock.now() }
            const writing = locks.start<unknown>(
                building
                    ? releases.updateRelease(scope, update, supersede)
                    : releases.createRelease(current, supersede)
            )
            await locks.waitsFor(writer.pid, holder.pid)
            await holder.client.query("UPDATE run SET status = 'succeeded' WHERE id = $1", [runId])
            await insert(holder.db, late)
            await holder.client.query('COMMIT')
            await writing

            expect(await statusOf(current.id)).toBe('ready')
            expect(await statusOf(deployed.id)).toBe('ready')
            expect(await store.getRelease(scope, late.id)).toMatchObject({
                status: 'superseded',
                supersededBy: current.id
            })
        })

        it.each(writers)('%s loses cleanly to a write committed while it waited', async (method) => {
            project = ids.next()
            const first = release('web-v1.0.0')
            const creating = method === 'createRelease'
            if (!creating) await create(first)
            const { holder, writer, releases } = await contend()
            const update = { id: first.id, expected: { rowVersion: 1 }, set: {}, now: clock.now() }
            const writing = locks.start<unknown>(
                creating
                    ? releases.createRelease(release('web-v1.0.0'), nothing)
                    : releases.updateRelease(scope, update, nothing)
            )
            await locks.waitsFor(writer.pid, holder.pid)
            if (creating) await insert(holder.db, first)
            else await holder.client.query('UPDATE release SET row_version = 2 WHERE id = $1', [first.id])
            await holder.client.query('COMMIT')

            expect(await writing).toEqual(
                creating ? { created: false, existing: expect.objectContaining({ id: first.id }) } : undefined
            )
        })
    })

    it('treats ids that are not UUIDs as not found', async () => {
        expect(await store.getRelease(scope, 'nope')).toBeUndefined()
        expect(await store.findRelease(scope, 'nope', 'web', 'web-v1.0.0')).toBeUndefined()
        expect(await store.listReleaseEvents(scope, 'nope')).toEqual([])
        expect(await store.listReleases(scope, { projectId: 'nope', limit: 10 })).toEqual([])
        const none = { projectId: 'nope', releaseTypeIds: ['web'], limit: 10 }
        expect(await store.listLatestReleases(scope, none)).toEqual([])
        expect(
            await store.updateRelease(
                scope,
                { id: 'nope', expected: { rowVersion: 1 }, set: {}, now: clock.now() },
                { events: [], jobs: [] }
            )
        ).toBeUndefined()
    })
})
