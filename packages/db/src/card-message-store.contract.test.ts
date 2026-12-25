// SPDX-License-Identifier: Apache-2.0
// CardMessageStore contract (.plan/10 §10.1): the same scenarios on SQLite, D1 and Postgres.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { CardLease, CardRecord } from './card-message-store.ts'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import { createPgCardMessageStore } from './pg-card-message-store.ts'
import { lockWaits } from './pg-lock.fixtures.ts'
import type { PgDb } from './pg-store.ts'
import type { Store } from './store.ts'

describe.each(harnesses)('CardMessageStore on %s', (dialect, make) => {
    let harness: Harness
    let store: Store
    let org: string
    let project: string
    let release: string
    let connection: string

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
            org = ids.next()
            project = ids.next()
            release = ids.next()
            connection = ids.next()
            await body()
        })

    const lease = (holder: string, overrides: Partial<CardLease> = {}): CardLease => ({
        id: ids.next(),
        projectId: project,
        channelId: 'releases',
        cardKey: `release:${release}`,
        connectionId: connection,
        updateMode: 'in_place',
        releaseId: release,
        holder,
        now: clock.now(),
        until: new Date(clock.now().getTime() + 60_000),
        ...overrides
    })

    const record = (id: string, holder: string, name = 'spaces/A/messages/1') => ({
        id,
        holder,
        connectionId: connection,
        updateMode: 'in_place' as const,
        target: 'spaces/A',
        channelMode: 'app' as const,
        platformRef: { name },
        threadKey: null,
        lastEvent: 'release.ready',
        releaseVersion: 3,
        releaseRevision: 1,
        configRevisionId: ids.next(),
        now: clock.now()
    })

    scenario('creates a card on its first lease, and lends it to one card job at a time', async () => {
        const first = await store.leaseCardMessage({ orgId: org }, lease('job-1'))

        expect(first).toMatchObject({
            orgId: org,
            projectId: project,
            channelId: 'releases',
            cardKey: `release:${release}`,
            connectionId: connection,
            updateMode: 'in_place',
            releaseId: release,
            platformRef: null,
            seq: 0
        })
        expect(await store.leaseCardMessage({ orgId: org }, lease('job-2'))).toBeUndefined()

        // A lease that ran out (its job died) is taken over.
        clock.advance(60_000)
        expect(await store.leaseCardMessage({ orgId: org }, lease('job-2'))).toMatchObject({ id: first?.id })
    })

    scenario('records what the holder posted, one seq up, and frees the card', async () => {
        const card = await store.leaseCardMessage({ orgId: org }, lease('job-1'))
        const id = card?.id as string

        expect(await store.recordCardMessage({ orgId: org }, record(id, 'job-2'))).toBe(false)
        expect(await store.recordCardMessage({ orgId: ids.next() }, record(id, 'job-1'))).toBe(false)
        expect(await store.recordCardMessage({ orgId: org }, record(id, 'job-1'))).toBe(true)
        // Recorded: the lease is gone, so a second record of the same lease is refused.
        expect(await store.recordCardMessage({ orgId: org }, record(id, 'job-1'))).toBe(false)

        const again = await store.leaseCardMessage({ orgId: org }, lease('job-2'))

        expect(again).toMatchObject({
            id,
            target: 'spaces/A',
            channelMode: 'app',
            releaseVersion: 3,
            platformRef: { name: 'spaces/A/messages/1' },
            lastEvent: 'release.ready',
            seq: 1
        })
        expect(
            await store.recordCardMessage({ orgId: org }, record(id, 'job-2', 'spaces/A/messages/1'))
        ).toBe(true)
        expect(await store.listCardMessages({ orgId: org }, project, `release:${release}`)).toMatchObject([
            { id, seq: 2 }
        ])
    })

    scenario('gives back a card with the fields of its type, and no other column', async () => {
        const fields = [
            'channelId channelMode connectionId configRevisionId cardKey createdAt id lapsedSend lastEvent orgId',
            'platformRef projectId releaseId releaseRevision releaseVersion seq target threadKey updateMode',
            'updatedAt runId renderHash'
        ]
            .join(' ')
            .split(' ')
            .sort()
        const leased = await store.leaseCardMessage({ orgId: org }, lease('job-1'))
        const [listed] = await store.listCardMessages({ orgId: org }, project, `release:${release}`)

        expect(Object.keys(leased ?? {}).sort()).toEqual(fields)
        expect(Object.keys(listed ?? {}).sort()).toEqual(fields)
    })

    scenario('keeps the run and the hash of what it recorded, until the next send', async () => {
        const scope = { orgId: org }
        const card = await store.leaseCardMessage(scope, lease('job-1'))
        const id = card?.id as string
        const run = ids.next()
        const listed = () => store.listCardMessages(scope, project, `release:${release}`)
        const soon = () => new Date(clock.now().getTime() + 60_000)

        expect(card).toMatchObject({ runId: null, renderHash: null })
        await store.recordCardMessage(scope, { ...record(id, 'job-1'), runId: run, renderHash: '1:def' })
        expect(await listed()).toMatchObject([{ runId: run, renderHash: '1:def', seq: 1 }])

        // Another holder's mark clears nothing.
        await store.leaseCardMessage(scope, lease('job-2'))
        expect(await store.markCardSend(scope, id, 'job-3', null, soon())).toBe(false)
        expect(await listed()).toMatchObject([{ renderHash: '1:def' }])

        // Cleared before an edit too, which marks nothing else: it may reach the channel and not be recorded.
        expect(await store.markCardSend(scope, id, 'job-2', null, soon())).toBe(true)
        expect(await listed()).toMatchObject([{ runId: run, renderHash: null }])

        await store.recordCardMessage(scope, record(id, 'job-2'))
        expect(await listed()).toMatchObject([{ runId: null, renderHash: null, seq: 2 }])
    })

    scenario('lets the holder take its own lease again', async () => {
        await store.leaseCardMessage({ orgId: org }, lease('job-1'))

        expect(await store.leaseCardMessage({ orgId: org }, lease('job-2'))).toBeUndefined()
        expect(await store.leaseCardMessage({ orgId: org }, lease('job-1'))).toMatchObject({ seq: 0 })
    })

    scenario('records a post that may have arrived without saying where, by its event', async () => {
        const card = await store.leaseCardMessage({ orgId: org }, lease('job-1'))
        const id = card?.id as string

        expect(
            await store.recordCardMessage({ orgId: org }, { ...record(id, 'job-1'), platformRef: null })
        ).toBe(true)
        expect(await store.leaseCardMessage({ orgId: org }, lease('job-2'))).toMatchObject({
            platformRef: null,
            lastEvent: 'release.ready',
            seq: 1
        })
    })

    const later = () => new Date(clock.now().getTime() + 60_000)

    scenario(
        'remembers what a holder was sending when its lease lapsed unrecorded, until a record',
        async () => {
            const card = await store.leaseCardMessage({ orgId: org }, lease('job-1'))
            const id = card?.id as string
            const sending = 'release.failed spaces/A'

            expect(card).toMatchObject({ lapsedSend: null })
            expect(await store.markCardSend({ orgId: org }, id, 'job-1', sending, later())).toBe(true)
            // Its own lease again: nothing lapsed, and what it marked is kept.
            expect(await store.leaseCardMessage({ orgId: org }, lease('job-1'))).toMatchObject({
                lapsedSend: null
            })

            clock.advance(60_000)
            expect(await store.leaseCardMessage({ orgId: org }, lease('job-2'))).toMatchObject({
                lapsedSend: sending
            })

            // A holder that stops before it sends anything leaves that as it was.
            clock.advance(60_000)
            expect(await store.leaseCardMessage({ orgId: org }, lease('job-3'))).toMatchObject({
                lapsedSend: sending
            })

            // Given back, or taken again by its holder, without a record: still known to have lapsed.
            await store.releaseCardMessage({ orgId: org }, id, 'job-3')
            expect(await store.leaseCardMessage({ orgId: org }, lease('job-4'))).toMatchObject({
                lapsedSend: sending
            })
            expect(await store.leaseCardMessage({ orgId: org }, lease('job-4'))).toMatchObject({
                lapsedSend: sending
            })

            // Nor does a lease taken after it was given back, and left to lapse with nothing marked, forget it.
            clock.advance(60_000)
            expect(await store.leaseCardMessage({ orgId: org }, lease('job-5'))).toMatchObject({
                lapsedSend: sending
            })

            // A record settles it.
            await store.recordCardMessage({ orgId: org }, record(id, 'job-5'))
            expect(await store.leaseCardMessage({ orgId: org }, lease('job-6'))).toMatchObject({
                lapsedSend: null,
                releaseRevision: 1
            })
        }
    )

    scenario('forgets what was marked when the lease is given back', async () => {
        const card = await store.leaseCardMessage({ orgId: org }, lease('job-1'))
        const id = card?.id as string

        await store.markCardSend({ orgId: org }, id, 'job-1', 'release.ready spaces/A', later())
        await store.releaseCardMessage({ orgId: org }, id, 'job-1')
        expect(await store.leaseCardMessage({ orgId: org }, lease('job-2'))).toMatchObject({
            lapsedSend: null
        })
    })

    scenario('marks what is being sent only for the holder, and gives it that long again', async () => {
        const card = await store.leaseCardMessage({ orgId: org }, lease('job-1'))
        const id = card?.id as string
        const mark = (orgId: string, holder: string) =>
            store.markCardSend({ orgId }, id, holder, 'release.ready spaces/A', later())

        expect(await mark(org, 'job-2')).toBe(false)
        expect(await mark(ids.next(), 'job-1')).toBe(false)

        clock.advance(50_000)
        expect(await mark(org, 'job-1')).toBe(true)
        clock.advance(30_000)
        expect(await store.leaseCardMessage({ orgId: org }, lease('job-2'))).toBeUndefined()

        // Another holder's now: the one before may not mark, and so may not send.
        clock.advance(30_000)
        await store.leaseCardMessage({ orgId: org }, lease('job-2'))
        expect(await mark(org, 'job-1')).toBe(false)
    })

    scenario('keeps a lease without marking a send, and leaves an earlier mark alone', async () => {
        const card = await store.leaseCardMessage({ orgId: org }, lease('job-1'))
        const id = card?.id as string
        const keep = (holder: string) => store.markCardSend({ orgId: org }, id, holder, null, later())

        expect(await keep('job-2')).toBe(false)
        clock.advance(50_000)
        expect(await keep('job-1')).toBe(true)
        clock.advance(30_000)
        expect(await store.leaseCardMessage({ orgId: org }, lease('job-2'))).toBeUndefined()

        // Lapsed with nothing marked: there is nothing a later holder should take as sent.
        clock.advance(30_000)
        expect(await store.leaseCardMessage({ orgId: org }, lease('job-2'))).toMatchObject({
            lapsedSend: null
        })
        expect(await keep('job-1')).toBe(false)

        expect(await store.markCardSend({ orgId: org }, id, 'job-2', 'release.ready spaces/A', later())).toBe(
            true
        )
        expect(await keep('job-2')).toBe(true)
        clock.advance(60_000)
        expect(await store.leaseCardMessage({ orgId: org }, lease('job-3'))).toMatchObject({
            lapsedSend: 'release.ready spaces/A'
        })
    })

    scenario('gives a lease back without recording anything', async () => {
        const card = await store.leaseCardMessage({ orgId: org }, lease('job-1'))

        await store.releaseCardMessage({ orgId: org }, card?.id as string, 'job-2')
        expect(await store.leaseCardMessage({ orgId: org }, lease('job-2'))).toBeUndefined()
        await store.releaseCardMessage({ orgId: org }, card?.id as string, 'job-1')
        expect(await store.leaseCardMessage({ orgId: org }, lease('job-2'))).toMatchObject({
            id: card?.id,
            platformRef: null,
            seq: 0
        })
    })

    scenario('keeps one card per channel and key, and each organization to its own', async () => {
        await store.leaseCardMessage({ orgId: org }, lease('job-1'))
        await store.leaseCardMessage({ orgId: org }, lease('job-1', { channelId: 'oncall' }))

        expect(
            (await store.listCardMessages({ orgId: org }, project, `release:${release}`)).map(
                (card) => card.channelId
            )
        ).toEqual(['oncall', 'releases'])
        expect(
            await store.leaseCardMessage({ orgId: ids.next() }, lease('job-3', { channelId: 'other' }))
        ).toMatchObject({ channelId: 'other' })
        expect(await store.listCardMessages({ orgId: ids.next() }, project, `release:${release}`)).toEqual([])
        expect(await store.listCardMessages({ orgId: org }, 'not-a-uuid', `release:${release}`)).toEqual([])
    })

    scenario(
        'queues, as a project is restored, a job for each card that was written while it was archived',
        async () => {
            const scope = { orgId: org }
            const run = ids.next()
            await store.createProject({
                id: project,
                orgId: org,
                slug: `c-${project.slice(-6)}`,
                name: 'C',
                now: clock.now()
            })
            /** A card of `channelId`, sent now. */
            const posted = async (channelId: string, more: Partial<CardRecord> = {}, key?: string) => {
                const card = await store.leaseCardMessage(
                    scope,
                    lease('job-1', { channelId, ...(key && { cardKey: key }) })
                )
                await store.recordCardMessage(scope, { ...record(card?.id as string, 'job-1'), ...more })
                return card?.id as string
            }
            /** What the card jobs queued since the last look were asked. */
            const seen = new Set<string>()
            const queued = async () => {
                const jobs = (await store.listJobs()).filter(
                    ({ id, orgId }) => orgId === org && !seen.has(id)
                )
                for (const { id } of jobs) seen.add(id)
                const channel = (payload: unknown) => String((payload as { channels: string[] }).channels)
                return jobs
                    .sort((one, two) => channel(one.payload).localeCompare(channel(two.payload)))
                    .map(({ type, payload }) => [type, payload])
            }
            const set = (archived: boolean, orgId = org) =>
                store.setProjectArchived(orgId, project, archived, clock.now(), ids.next())
            const before = await posted('before')

            // Longer than two clocks may be apart.
            clock.advance(16_000)
            expect(await set(true)).toBe(true)
            const during = await posted('during')
            // Written since, by a worker whose clock runs behind that of the server that archived.
            await posted('skewed', { now: new Date(clock.now().getTime() - 10_000) })
            await posted('run-news', { runId: run })
            await posted('own-card', { runId: run }, `release:${release}/run:${run}`)
            // Nothing to edit: a reply or a new message is posted, or nothing is known to be out there.
            await posted('thread', { updateMode: 'thread' })
            await posted('unsure', { platformRef: null })
            // No run waits for this one.
            await posted('approval', { runId: run }, `run:${run}`)

            // A card that a restore has yet to see.
            await store.redrawIfRestored(scope, during, clock.now(), ids.next())
            expect(await set(false, ids.next())).toBe(false)
            expect(await queued()).toEqual([])

            expect(await set(false)).toBe(true)
            expect(await queued()).toEqual([
                ['notify.card', { releaseId: release, channels: ['during'], redraw: true }],
                ['notify.run_card', { runId: run, channels: ['own-card'], redraw: true }],
                ['notify.run_card', { runId: run, channels: ['run-news'], redraw: true }],
                ['notify.card', { releaseId: release, channels: ['skewed'], redraw: true }]
            ])
            expect(await set(false)).toBe(false)
            expect(await queued()).toEqual([])

            await store.redrawIfRestored({ orgId: ids.next() }, during, clock.now(), ids.next())
            expect(await queued()).toEqual([])
            // Whenever it was written: the job that drew it knows that it has nothing to press.
            await store.redrawIfRestored(scope, before, clock.now(), ids.next())
            expect(await queued()).toEqual([
                ['notify.card', { releaseId: release, channels: ['before'], redraw: true }]
            ])
        }
    )

    describe.runIf(dialect === 'postgres')('while a restore is being committed', () => {
        const locks = lockWaits(() => (store.authDatabase.db as PgDb).$client)

        scenario('waits for it, and queues the card the restore could not see', async () => {
            const scope = { orgId: org }
            await store.createProject({
                id: project,
                orgId: org,
                slug: `w-${project.slice(-6)}`,
                name: 'W',
                now: clock.now()
            })
            await store.setProjectArchived(org, project, true, clock.now())
            const holder = await locks.connect()
            // Under this default, only a transaction that asks for read committed reads the row anew.
            const worker = await locks.connect('repeatable read')
            await holder.client.query('BEGIN')
            await holder.client.query('SELECT id FROM project WHERE id = $1 FOR NO KEY UPDATE', [project])
            await holder.client.query('UPDATE project SET archived_at = NULL WHERE id = $1', [project])
            // The restore has made its pick: this card is recorded after it, before it commits.
            const card = await store.leaseCardMessage(scope, lease('job-1'))
            await store.recordCardMessage(scope, record(card?.id as string, 'job-1'))

            const cards = createPgCardMessageStore(worker.db)
            const asking = locks.start(
                cards.redrawIfRestored(scope, card?.id as string, clock.now(), ids.next())
            )
            await locks.waitsFor(worker.pid, holder.pid)
            await holder.client.query('COMMIT')
            await asking

            const jobs = (await store.listJobs()).filter(({ orgId }) => orgId === org)
            expect(jobs.map(({ type, payload }) => [type, payload])).toEqual([
                ['notify.card', { releaseId: release, channels: ['releases'], redraw: true }]
            ])
        })
    })
})
