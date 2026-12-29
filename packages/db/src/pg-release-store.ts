// SPDX-License-Identifier: Apache-2.0
// ReleaseStore on Postgres (.plan/10 §8, §14). Each write is a transaction that first takes an advisory lock
// on the project (shared with run admission), so two ready releases of one type cannot both miss each other when
// deciding what they supersede; the row write's RETURNING decides whether any side effect runs.

import {
    type CreateReleaseResult,
    type FieldValue,
    type KeptChange,
    type NewRelease,
    type OrgScope,
    RELEASE_CARD_JOB,
    type ReleaseAuthor,
    type ReleaseChanges,
    type ReleaseRecord,
    type ReleaseSummary,
    type ReleaseUpdate,
    type ReleaseVersion,
    type ReleaseWrite
} from '@grantgate/core'
import { and, asc, desc, eq, getColumns, inArray, or, type SQL, sql } from 'drizzle-orm'
import { isUuid } from './config-store.ts'
import { expiryTime, insertJob, lockProjectRuns, type PgDb, type Tx } from './pg-store.ts'
import { change, release, releaseEvent } from './schema/pg.ts'
import { newerReadyText, releaseOlder, undeployedText, unstartedRunList } from './schema/shared.ts'
import {
    assertReleaseIds,
    cardSeedOf,
    RELEASE_NEWS_EVENTS,
    type ReleaseEventRow,
    type ReleaseListQuery,
    type ReleaseStore
} from './store.ts'

type Row = typeof release.$inferSelect

/**
 * Both writers decide from rows after waiting for the project lock. At repeatable read, which a server,
 * database or role default may ask for, they would see the rows as they were before the wait.
 */
const readCommitted = { isolationLevel: 'read committed' } as const

const toSummary = (row: Row): ReleaseSummary => {
    const { opToken: _token, ...rest } = row

    return {
        ...rest,
        version: row.version as ReleaseVersion,
        status: row.status as ReleaseRecord['status'],
        source: row.source as ReleaseRecord['source'],
        fields: row.fields as Record<string, FieldValue>,
        authors: row.authors as ReleaseAuthor[]
    }
}

/** A release's changes as one JSON list, read by the statement that reads its row. */
const changeList = sql<ListedRow[]>`(
    SELECT coalesce(jsonb_agg(jsonb_build_object(
        'sha', c.sha, 'message', c.message, 'authorName', c.author_name, 'authorLogin', c.author_login,
        'prNumber', c.pr_number, 'prUrl', c.pr_url, 'issueKeys', c.issue_keys,
        -- Milliseconds: as text, the time would depend on the session's time zone.
        'committedAt', round(extract(epoch FROM c.committed_at) * 1000)) ORDER BY c.position), '[]'::jsonb)
    FROM change AS c WHERE c.release_id = release.id)`

type ListedRow = Omit<KeptChange, 'committedAt'> & { committedAt: number | null }

const toRecord = ({ changes, ...row }: Row & { changes: ListedRow[] }): ReleaseRecord => ({
    ...toSummary(row),
    changes: changes.map(({ committedAt, ...kept }) => ({
        ...kept,
        committedAt: committedAt === null ? null : new Date(committedAt)
    }))
})

const changeRows = (orgId: string, releaseId: string, changes: readonly KeptChange[]) =>
    changes.map((kept, position) => ({ ...kept, id: crypto.randomUUID(), orgId, releaseId, position }))

/** The release columns a change sets; undefined fields are left alone. The list has rows of its own. */
const changeColumns = ({ changes: _list, ...set }: ReleaseChanges): Partial<typeof release.$inferInsert> =>
    Object.fromEntries(Object.entries(set).filter(([, value]) => value !== undefined))

/**
 * A card job for each event in `from` (id, release_id, org_id): one per release a write superseded or
 * restored. Each job id is the write's seed (an IdGenerator id) with its last 12 hex digits replaced by the
 * event's id, which never repeats.
 */
const cards = (from: SQL, seed: string, now: Date) => sql`
    INSERT INTO job (id, org_id, type, payload, status, priority, run_at, max_attempts, dedupe_key, created_at, updated_at)
    SELECT (substr(${seed}, 1, 24) || lpad(to_hex(id), 12, '0'))::uuid, org_id, ${RELEASE_CARD_JOB},
           jsonb_build_object('releaseId', release_id), 'pending', 0,
           ${now}::timestamptz, 5, NULL, ${now}::timestamptz, ${now}::timestamptz
    FROM ${from}`

/**
 * Holds the runs of the release's type that could still succeed (queued, running, or timed out and still
 * taking a late result) until the transaction ends, so the "never deployed" checks below see every run
 * that succeeds before they decide, and none succeeds in between.
 */
const lockRuns = (tx: Tx, releaseId: string) =>
    tx.execute(sql`
        SELECT run.id FROM run
        JOIN release AS r ON run.release_id = r.id
        JOIN release AS cur ON r.project_id = cur.project_id AND r.release_type_id = cur.release_type_id
        WHERE cur.id = ${releaseId}::uuid AND run.status IN ('queued', 'running', 'timed_out')
        FOR SHARE OF run`)

async function sideEffects(tx: Tx, releaseId: string, write: ReleaseWrite, now: Date) {
    const seed = cardSeedOf(write)

    if (write.supersede || write.restore || write.resupersede) {
        await lockRuns(tx, releaseId)
    }

    for (const event of write.events) {
        await tx.execute(sql`
            INSERT INTO release_event (org_id, release_id, type, payload, actor, created_at)
            SELECT org_id, id, ${event.type}, ${JSON.stringify(event.payload ?? {})}::jsonb, ${event.actor},
                   ${now}::timestamptz
            FROM release WHERE id = ${releaseId}::uuid`)
    }

    if (write.resupersede) {
        // Ready again after it was superseded once: behind a newer ready release, if one is there and it was
        // never deployed, else no longer superseded by anything (ReleaseWrite.resupersede).
        // Only one ready after it first was: an older one ready before it would not have superseded it then.
        const newer = sql.raw(newerReadyText('release', true))
        const behind = sql`id = ${releaseId}::uuid AND status = 'ready' AND superseded_by IS NOT NULL
            AND ${sql.raw(undeployedText('release'))} AND ${newer} IS NOT NULL`

        await tx.execute(sql`
            INSERT INTO release_event (org_id, release_id, type, payload, actor, created_at)
            SELECT org_id, id, 'superseded', jsonb_build_object('supersededBy', ${newer}), 'system', ${now}::timestamptz
            FROM release WHERE ${behind}`)
        await tx.execute(
            sql`UPDATE release SET status = 'superseded', superseded_by = ${newer} WHERE ${behind}`
        )
        await tx.execute(
            sql`UPDATE release SET superseded_by = NULL WHERE id = ${releaseId}::uuid AND status = 'ready'`
        )
    }

    if (write.supersede) {
        // Older ready releases of the same project and type that no run deployed (03 §7.7), by version and
        // then by when they were announced.
        await tx.execute(sql`
            WITH superseded AS (
                UPDATE release AS prev
                SET status = 'superseded', superseded_by = cur.id, updated_at = ${now}::timestamptz,
                    row_version = prev.row_version + 1
                FROM release AS cur
                WHERE cur.id = ${releaseId}::uuid AND cur.status = 'ready'
                  AND prev.project_id = cur.project_id AND prev.release_type_id = cur.release_type_id
                  AND prev.status = 'ready' AND prev.id <> cur.id
                  AND ${releaseOlder('prev', 'cur')}
                  AND NOT EXISTS (SELECT 1 FROM run WHERE run.release_id = prev.id AND run.status = 'succeeded')
                RETURNING prev.id, prev.org_id
            ), events AS (
                INSERT INTO release_event (org_id, release_id, type, payload, actor, created_at)
                SELECT org_id, id, 'superseded', ${JSON.stringify({ supersededBy: releaseId })}::jsonb, 'system',
                       ${now}::timestamptz
                FROM superseded
                RETURNING id, release_id, org_id
            )
            ${cards(sql`events`, seed as string, now)}`)
    }

    if (write.restore) {
        // What it superseded is back, unless it was never deployed and a newer ready release of its type
        // became ready after it did, which would have superseded it on its own (03 §7.7). A release put back
        // to building hands back what it superseded in turn, so each level runs after the one above it and
        // sees the releases that level made ready (03 D-03.32).
        let gone: string[] = [releaseId]

        while (gone.length > 0) {
            const level = await tx.execute<{ id: string }>(sql`
                WITH prev AS (
                    SELECT p.id, p.ready_at, p.build_pending, p.superseded_by AS was,
                           ${write.restoreRepoints === false ? sql`NULL::uuid` : sql.raw(newerReadyText('p', true))} AS newer,
                           ${sql.raw(undeployedText('p'))} AS undeployed
                    FROM release AS p JOIN release AS cur ON p.superseded_by = cur.id
                    WHERE cur.id IN (${sql.join(
                        gone.map((id) => sql`${id}::uuid`),
                        sql`, `
                    )}) AND cur.status <> 'ready' AND p.status = 'superseded'
                ), moved AS (
                    UPDATE release
                    SET status = CASE WHEN prev.undeployed AND prev.newer IS NOT NULL THEN 'superseded'
                                      WHEN prev.build_pending THEN 'building' ELSE 'ready' END,
                        -- A release handed to a newer one is still superseded: its pending rebuild stays pending.
                        build_pending = CASE WHEN prev.undeployed AND prev.newer IS NOT NULL THEN prev.build_pending
                                             ELSE false END,
                        -- Handed on: the newer one. Back to building: still what took its place (03 D-03.30).
                        superseded_by = CASE WHEN prev.undeployed AND prev.newer IS NOT NULL THEN prev.newer
                                             WHEN prev.build_pending THEN release.superseded_by END,
                        updated_at = ${now}::timestamptz,
                        row_version = release.row_version + 1
                    FROM prev WHERE release.id = prev.id
                    RETURNING release.id, release.org_id, release.status, release.superseded_by, prev.was
                ), events AS (
                    INSERT INTO release_event (org_id, release_id, type, payload, actor, created_at)
                    SELECT org_id, id,
                           CASE WHEN status = 'superseded' THEN 'superseded' ELSE 'restored' END,
                           CASE WHEN status = 'superseded' THEN jsonb_build_object('supersededBy', superseded_by)
                                ELSE jsonb_build_object('wasSupersededBy', was, 'status', status) END,
                           'system', ${now}::timestamptz
                    FROM moved
                    RETURNING id, release_id, org_id
                ), carded AS (
                    ${cards(sql`events`, seed as string, now)}
                )
                SELECT id FROM moved WHERE status = 'building'`)

            gone = level.rows.map((row) => row.id)
        }
    }

    for (const item of write.jobs) {
        await insertJob(tx, item)
    }
}

/** Runs of the release that had not started become expired, each with a status_changed event (10 §14). */
const expireRuns = async (
    tx: Tx,
    releaseId: string,
    reason: NonNullable<ReleaseUpdate['expireOpenRuns']>,
    now: Date
) => {
    const finished = expiryTime(sql`${now}::timestamptz`)

    const written = await tx.execute<{ run_id: string }>(sql`
        WITH before AS (
            SELECT id, status FROM run
            WHERE release_id = ${releaseId}::uuid AND status IN (${unstartedRunList})
            ORDER BY expires_at, id FOR UPDATE
        ), expired AS (
            UPDATE run SET status = 'expired', finished_at = ${finished}, updated_at = ${finished},
                           version = run.version + 1
            FROM before
            WHERE run.id = before.id AND run.status IN (${unstartedRunList})
            RETURNING run.id, run.org_id, run.finished_at, before.status AS from_status
        )
        INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
        SELECT org_id, id, 'status_changed', from_status, 'expired',
               jsonb_build_object('reason', ${reason}::text,
                                  'releaseRevision', (SELECT revision FROM release WHERE id = ${releaseId}::uuid)),
               'system',
               finished_at
        FROM expired
        RETURNING run_id`)

    return written.rows.map((row) => row.run_id)
}

export function createPgReleaseStore(db: PgDb): ReleaseStore {
    // Ids are uuid columns here; anything else is not found, as on SQLite and D1.
    const withChanges = { ...getColumns(release), changes: changeList }

    const getRelease = async (scope: OrgScope, id: string) => {
        if (!isUuid(scope.orgId) || !isUuid(id)) {
            return undefined
        }

        const [row] = await db
            .select(withChanges)
            .from(release)
            .where(and(eq(release.orgId, scope.orgId), eq(release.id, id)))
            .limit(1)

        return row && toRecord(row)
    }

    const getReleaseSummary = async (scope: OrgScope, id: string) => {
        if (!isUuid(scope.orgId) || !isUuid(id)) {
            return undefined
        }

        const [row] = await db
            .select()
            .from(release)
            .where(and(eq(release.orgId, scope.orgId), eq(release.id, id)))
            .limit(1)

        return row && toSummary(row)
    }

    const findRelease = async (scope: OrgScope, projectId: string, releaseTypeId: string, tag: string) => {
        if (!isUuid(scope.orgId) || !isUuid(projectId)) {
            return undefined
        }

        const [row] = await db
            .select(withChanges)
            .from(release)
            .where(
                and(
                    eq(release.orgId, scope.orgId),
                    eq(release.projectId, projectId),
                    eq(release.releaseTypeId, releaseTypeId),
                    eq(release.tag, tag)
                )
            )
            .limit(1)

        return row && toRecord(row)
    }

    return {
        getRelease,
        getReleaseSummary,
        findRelease,

        async createRelease(input: NewRelease, write: ReleaseWrite): Promise<CreateReleaseResult> {
            assertReleaseIds(input)
            cardSeedOf(write)

            const { changes, ...columns } = input
            const created = await db.transaction(async (tx) => {
                await lockProjectRuns(tx, input.projectId)

                const inserted = await tx
                    .insert(release)
                    .values({ ...columns, updatedAt: input.createdAt })
                    .onConflictDoNothing()
                    .returning({ id: release.id })

                if (inserted.length === 0) {
                    return false
                }

                if (changes?.length) {
                    await tx.insert(change).values(changeRows(input.orgId, input.id, changes))
                }

                await sideEffects(tx, input.id, write, input.createdAt)
                return true
            }, readCommitted)

            if (created) {
                return { created: true, release: (await getRelease(input, input.id)) as ReleaseRecord }
            }

            const existing = await findRelease(input, input.projectId, input.releaseTypeId, input.tag)

            if (!existing) {
                throw new Error(
                    `Release ${input.id} was not created, and no release has its tag ${input.tag}`
                )
            }

            return { created: false, existing }
        },

        async updateRelease(
            scope: OrgScope,
            { id, expected, set, expireOpenRuns, now }: ReleaseUpdate,
            write: ReleaseWrite
        ) {
            cardSeedOf(write)

            if (!isUuid(scope.orgId) || !isUuid(id)) {
                return undefined
            }

            let expired: string[] = []
            const updated = await db.transaction(async (tx) => {
                const [current] = await tx
                    .select({ projectId: release.projectId })
                    .from(release)
                    .where(and(eq(release.orgId, scope.orgId), eq(release.id, id)))

                if (!current) {
                    return false
                }

                await lockProjectRuns(tx, current.projectId)

                const rows = await tx
                    .update(release)
                    .set({
                        ...changeColumns(set),
                        updatedAt: now,
                        rowVersion: sql`${release.rowVersion} + 1`
                    })
                    .where(
                        and(
                            eq(release.orgId, scope.orgId),
                            eq(release.id, id),
                            eq(release.rowVersion, expected.rowVersion)
                        )
                    )
                    .returning({ id: release.id })

                // Losing the race (0 rows) means no side effects at all.
                if (rows.length === 0) {
                    return false
                }

                // The list is replaced whole.
                if (set.changes) {
                    await tx.delete(change).where(eq(change.releaseId, id))

                    if (set.changes.length) {
                        await tx.insert(change).values(changeRows(scope.orgId, id, set.changes))
                    }
                }

                if (expireOpenRuns) {
                    expired = await expireRuns(tx, id, expireOpenRuns, now)
                }

                await sideEffects(tx, id, write, now)
                return true
            }, readCommitted)

            const record = updated ? await getRelease(scope, id) : undefined

            return record && expired.length > 0 ? { ...record, expired } : record
        },

        async listReleases(scope: OrgScope, query: ReleaseListQuery): Promise<ReleaseSummary[]> {
            const { after } = query

            if (!isUuid(scope.orgId) || !isUuid(query.projectId) || (after && !isUuid(after.id))) {
                return []
            }

            const rows = await db
                .select()
                .from(release)
                .where(
                    and(
                        eq(release.orgId, scope.orgId),
                        eq(release.projectId, query.projectId),
                        query.releaseTypeId === undefined
                            ? undefined
                            : eq(release.releaseTypeId, query.releaseTypeId),
                        query.statuses === undefined
                            ? undefined
                            : inArray(release.status, [...query.statuses]),
                        // Under "C", lower() folds A to Z only, as SQLite's does.
                        query.search === undefined
                            ? undefined
                            : sql`strpos(lower(${release.tag} COLLATE "C"), lower(${query.search}::text COLLATE "C")) > 0`,
                        ...(after === undefined
                            ? []
                            : [
                                  // Where the index starts reading: without it, every release newer than
                                  // the cursor is read and tested.
                                  sql`${release.createdAt} <= ${after.createdAt}`,
                                  or(
                                      sql`${release.createdAt} < ${after.createdAt}`,
                                      sql`${release.id} < ${after.id}`
                                  )
                              ])
                    )
                )
                // Written as `release_recent` is made. `created_at` is never null, so `DESC` alone would give
                // the same order, but it puts nulls first, and Postgres then sorts every release of the
                // project to give one page.
                .orderBy(sql`${release.createdAt} DESC NULLS LAST`, desc(release.id))
                .limit(query.limit)

            return rows.map(toSummary)
        },

        async listLatestReleases(scope, { projectId, releaseTypeIds, limit }) {
            if (!isUuid(scope.orgId) || !isUuid(projectId)) {
                return []
            }
            const rows = await db
                .select(withChanges)
                .from(release)
                .where(
                    and(
                        eq(release.orgId, scope.orgId),
                        eq(release.projectId, projectId),
                        inArray(release.releaseTypeId, [...releaseTypeIds])
                    )
                )
                // As release_recent is ordered: with nulls first, every release is read and sorted.
                .orderBy(sql`${release.createdAt} DESC NULLS LAST`, desc(release.id))
                .limit(limit)

            return rows.map(toRecord)
        },

        async getReleaseNewsAt(scope: OrgScope, id: string) {
            if (!isUuid(scope.orgId) || !isUuid(id)) {
                return undefined
            }

            const [row] = await db
                .select({ createdAt: releaseEvent.createdAt })
                .from(releaseEvent)
                .where(
                    and(
                        eq(releaseEvent.orgId, scope.orgId),
                        eq(releaseEvent.releaseId, id),
                        inArray(releaseEvent.type, [...RELEASE_NEWS_EVENTS])
                    )
                )
                .orderBy(desc(releaseEvent.id))
                .limit(1)

            return row?.createdAt
        },

        async addExternalResult({ orgId }, releaseId, result, actor, now, takenSince) {
            if (!isUuid(orgId) || !isUuid(releaseId)) return false

            return db.transaction(async (tx) => {
                // Held until the commit, so that the next writer's statement sees this one's event.
                const locked = await tx.execute<{ id: string }>(sql`
                    SELECT id FROM release WHERE id = ${releaseId}::uuid AND org_id = ${orgId}::uuid
                    FOR NO KEY UPDATE`)
                if (!locked.rows.length) return false
                const written = await tx.execute<{ id: string }>(sql`
                    INSERT INTO release_event (org_id, release_id, type, payload, actor, created_at)
                    SELECT org_id, id, 'external_result', ${JSON.stringify(result)}::jsonb, ${actor},
                        ${now.toISOString()}::timestamptz
                    FROM release WHERE id = ${releaseId}::uuid
                        AND NOT EXISTS (SELECT 1 FROM release_event AS told WHERE told.release_id = release.id
                            AND told.type = 'external_result' AND told.payload ->> 'report' = ${result.report}
                            AND told.created_at >= ${takenSince.toISOString()}::timestamptz)
                    RETURNING id`)

                return written.rows.length > 0
            }, readCommitted)
        },

        async listReleaseEvents(
            scope: OrgScope,
            releaseId: string,
            page?: { last: number }
        ): Promise<ReleaseEventRow[]> {
            if (!isUuid(scope.orgId) || !isUuid(releaseId)) {
                return []
            }

            const where = and(eq(releaseEvent.orgId, scope.orgId), eq(releaseEvent.releaseId, releaseId))
            const rows = page
                ? (
                      await db
                          .select()
                          .from(releaseEvent)
                          .where(where)
                          .orderBy(desc(releaseEvent.id))
                          .limit(page.last)
                  ).reverse()
                : await db.select().from(releaseEvent).where(where).orderBy(asc(releaseEvent.id))

            return rows.map(({ orgId: _org, ...row }) => ({
                ...row,
                type: row.type as ReleaseEventRow['type'],
                payload: row.payload as Record<string, unknown>
            }))
        }
    }
}
