// SPDX-License-Identifier: Apache-2.0
// The runs that say which environments a release has reached: the same scenarios on SQLite, D1 and Postgres.

import { RUN_STATUSES, type RunStatus } from '@grantgate/config-model'
import { CANCELLED_UNCONFIRMED, runUnstarted, type StoredRunStart } from '@grantgate/core'
import { type SQL, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import type { PgDb } from './pg-store.ts'
import type { SqliteDb } from './sqlite-store.ts'
import type { NewRun, Store } from './store.ts'

describe.each(harnesses)('the runs behind deployments on %s', (_dialect, make) => {
    let harness: Harness
    let store: Store
    let orgId: string
    let projectId: string
    let releaseId: string

    const execute = async (statement: SQL) => {
        const { db, provider } = store.authDatabase
        await (provider === 'pg' ? (db as PgDb).execute(statement) : (db as SqliteDb).run(statement))
    }
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString()

    const release = async (inProject = projectId) => {
        const id = ids.next()
        const now = clock.now().toISOString()
        await execute(sql`INSERT INTO release
            (id, org_id, project_id, release_type_id, tag, version, version_sort, commit_sha, status, source,
             revision, config_revision_id, announced_by, created_at, updated_at)
            VALUES (${id}, ${orgId}, ${inProject}, 'app', ${id}, '{"raw":"1.4.0"}', 'a', 'abc123', 'ready',
                    'api', 2, ${ids.next()}, 'token:t', ${now}, ${now})`)
        return id
    }

    const project = async () => {
        const id = ids.next()
        await store.createProject({ id, orgId, slug: `web-${id}`, name: 'web', now: clock.now() })
        return id
    }

    /** What is true of a run after it was asked for. */
    interface Came {
        status: RunStatus
        startedAt?: boolean
        uncertain?: boolean
        external?: boolean
        token?: boolean
        code?: string
        providerStatus?: number | string
        reported?: boolean
        finishedAt?: string
        revision?: number | null
    }

    const run = async (came: Came, over: Partial<NewRun> = {}) => {
        const id = ids.next()
        clock.advance(1_000)
        const created = await store.createRun({
            id,
            orgId,
            projectId,
            releaseId,
            actionId: 'ship',
            environmentId: 'staging',
            status: 'awaiting_approval',
            actorId: `user:${ids.next()}`,
            source: 'web',
            lockKey: null,
            envKey: null,
            envExclusive: false,
            now: clock.now(),
            ...over
        })
        if (!created.created) throw new Error('the run was not created')

        const { code, providerStatus, finishedAt, revision = 2 } = came
        const error = { ...(code && { code }), ...(providerStatus !== undefined && { providerStatus }) }
        await execute(sql`UPDATE run SET status = ${came.status},
            started_at = ${came.startedAt ? at(0) : null},
            dispatch_uncertain = ${came.uncertain ? sql`TRUE` : sql`FALSE`},
            external_ref = ${came.external ? '{"id":"1"}' : null},
            callback_token_hash = ${came.token ? 'h' : null},
            result = ${code || providerStatus !== undefined ? JSON.stringify({ error }) : null},
            finished_at = ${finishedAt ?? null},
            release_revision = ${revision}
            WHERE id = ${id}`)
        if (came.reported) {
            await execute(sql`INSERT INTO run_event (org_id, run_id, type, payload, actor, created_at)
                VALUES (${orgId}, ${id}, 'late_update', '{}', 'token:t', ${at(0)})`)
        }

        return { id, number: created.run.number }
    }

    const found = async (releaseIds = [releaseId], except?: string, inProject = projectId, org = orgId) =>
        (await store.listDeploymentRuns({ orgId: org }, inProject, releaseIds, except)).toSorted(
            (left, right) => left.number - right.number
        )
    const numbers = async (...query: Parameters<typeof found>) =>
        (await found(...query)).map(({ number }) => number)

    beforeAll(async () => {
        harness = make()
        store = await harness.open()
    })
    afterAll(async () => {
        try {
            await store?.close()
        } finally {
            await harness?.dispose()
        }
    })
    beforeEach(async () => {
        orgId = ids.next()
        await execute(sql`INSERT INTO auth_organization (id, name, slug, created_at)
            VALUES (${orgId}, 'Acme', ${orgId}, ${clock.now().toISOString()})`)
        projectId = await project()
        releaseId = await release()
    })

    it('counts a run that was or may have been sent, and no other, as runUnstarted tells them', async () => {
        const errors = (status: RunStatus): Array<Pick<Came, 'code' | 'providerStatus'>> => {
            if (status === 'cancelled') return [{}, { code: CANCELLED_UNCONFIRMED }, { code: 'other' }]
            if (status !== 'dispatch_failed') return [{}]
            return [
                {},
                { code: 'correlation_timeout' },
                { code: 'correlation_timeout', providerStatus: 422 },
                { code: 'refused', providerStatus: 422 },
                { code: 'refused', providerStatus: 401 },
                { code: 'refused', providerStatus: 409 },
                { code: 'refused', providerStatus: 500 },
                { code: 'refused', providerStatus: '422' },
                { code: 'refused' }
            ]
        }
        const came: Came[] = RUN_STATUSES.flatMap((status) => [
            ...[false, true].flatMap((token) => errors(status).map((error) => ({ status, token, ...error }))),
            { status, startedAt: true },
            { status, uncertain: true },
            { status, external: true },
            { status, reported: true }
        ])
        const expected: number[] = []

        // Each in an environment of its own, so that none hides another.
        for (const [index, each] of came.entries()) {
            const { number } = await run(each, { environmentId: `e${index}` })
            const stored: StoredRunStart = {
                status: each.status,
                startedAt: each.startedAt ? new Date(at(0)) : null,
                dispatchUncertain: !!each.uncertain,
                keepsToken: !!each.token,
                errorCode: each.code ?? null,
                errorStatus: typeof each.providerStatus === 'number' ? each.providerStatus : null,
                foundAtProvider: !!each.external,
                reportedBack: !!each.reported
            }
            const unstarted = runUnstarted(stored)
            if (unstarted !== 'never' && unstarted !== 'not_yet') expected.push(number)
        }

        expect(expected.length).toBeGreaterThan(0)
        expect(expected.length).toBeLessThan(came.length)
        expect(await numbers()).toEqual(expected)
    })

    it('gives the run that happened last: one going on, then by when it ended, then by number', async () => {
        const succeeded = (minute: number): Came => ({
            status: 'succeeded',
            startedAt: true,
            finishedAt: at(minute)
        })
        const late = await run(succeeded(30))
        const newer = await run(succeeded(20))
        expect(await numbers()).toEqual([late.number])

        const first = await run(succeeded(30))
        expect(await numbers()).toEqual([first.number])

        const older = await run({ status: 'running', startedAt: true })
        await run(succeeded(90))
        expect(await found()).toEqual([
            {
                releaseId,
                environmentId: 'staging',
                actionId: 'ship',
                releaseRevision: 2,
                number: older.number,
                status: 'running',
                finishedAt: null
            }
        ])
        expect(newer.number).toBeLessThan(first.number)

        const claimed = await run({ status: 'queued', token: true, uncertain: true })
        expect(await numbers()).toEqual([claimed.number])
        // The one judged does not see itself: the one before it is then the last.
        expect(await numbers([releaseId], claimed.id)).toEqual([older.number])
    })

    it('keeps each environment, action and build apart, and leaves out a run without an environment', async () => {
        const done: Came = { status: 'failed', startedAt: true, finishedAt: at(1) }
        const staging = await run(done)
        const production = await run(done, { environmentId: 'production' })
        const test = await run(done, { actionId: 'test' })
        const earlier = await run({ ...done, revision: 1 })
        const unknown = await run({ ...done, revision: null })
        await run(done, { environmentId: null })

        expect(
            (await found()).map(({ number, environmentId, actionId, releaseRevision, finishedAt }) => [
                number,
                environmentId,
                actionId,
                releaseRevision,
                finishedAt?.toISOString()
            ])
        ).toEqual([
            [staging.number, 'staging', 'ship', 2, at(1)],
            [production.number, 'production', 'ship', 2, at(1)],
            [test.number, 'staging', 'test', 2, at(1)],
            [earlier.number, 'staging', 'ship', 1, at(1)],
            [unknown.number, 'staging', 'ship', null, at(1)]
        ])
    })

    it('reads a page of releases at once, and nothing of another release, project or organization', async () => {
        const done: Came = { status: 'succeeded', startedAt: true, finishedAt: at(1) }
        const one = await run(done)
        const otherRelease = await release()
        const two = await run(done, { releaseId: otherRelease })
        await run(done, { releaseId: await release() })

        expect(
            (await found([releaseId, otherRelease])).map(({ releaseId, number }) => [releaseId, number])
        ).toEqual([
            [releaseId, one.number],
            [otherRelease, two.number]
        ])
        expect(await numbers([])).toEqual([])
        expect(await numbers(['no-release'])).toEqual([])
        expect(await numbers([releaseId], 'no-run')).toEqual([one.number])
        expect(await numbers([releaseId], undefined, await project())).toEqual([])
        expect(await numbers([releaseId], undefined, projectId, ids.next())).toEqual([])
    })
})
