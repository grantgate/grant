// SPDX-License-Identifier: Apache-2.0
// ReleaseStore on SQLite, shared by better-sqlite3 and D1 (.plan/10 §8, §14). A write is one atomic group:
// the release row first, tagged with a fresh op_token, then every side effect guarded by that token, so a
// write that loses its race (another announce created the tag, or changed the revision) writes nothing.
// Nothing here may import Node APIs: the D1 entry bundles this file for Workers.

import {
    type CreateReleaseResult,
    type FieldValue,
    type KeptChange,
    type NewRelease,
    type NewReleaseEvent,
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
import { isUuid, sameId } from './config-store.ts'
import { newerReadyText, releaseOlder, undeployedText, unstartedRunList } from './schema/shared.ts'
import { release, releaseEvent } from './schema/sqlite.ts'
import { expiryTime } from './sqlite-run-guards.ts'
import { iso, isoOrNull, jobIf, type SqliteDriver, type Statement } from './sqlite-store.ts'
import {
    assertReleaseIds,
    cardSeedOf,
    RELEASE_NEWS_EVENTS,
    type ReleaseEventRow,
    type ReleaseListQuery,
    type ReleaseStore
} from './store.ts'

type Row = typeof release.$inferSelect

/** Levels restoreRest runs after the group before it gives up: far more than releases ever chain. */
const MAX_RESTORE_FOLLOW_UPS = 100

const toSummary = (row: Row): ReleaseSummary => ({
    id: row.id,
    orgId: row.orgId,
    projectId: row.projectId,
    releaseTypeId: row.releaseTypeId,
    tag: row.tag,
    version: JSON.parse(row.version) as ReleaseVersion,
    versionSort: row.versionSort,
    commitSha: row.commitSha,
    ref: row.ref,
    url: row.url,
    status: row.status as ReleaseRecord['status'],
    source: row.source as ReleaseRecord['source'],
    fields: JSON.parse(row.fields) as Record<string, FieldValue>,
    authors: JSON.parse(row.authors) as ReleaseAuthor[],
    changesCount: row.changesCount,
    buildUrl: row.buildUrl,
    revision: row.revision,
    configRevisionId: row.configRevisionId,
    announcedBy: row.announcedBy,
    supersededBy: row.supersededBy,
    enrichedAt: row.enrichedAt === null ? null : new Date(row.enrichedAt),
    readyAt: row.readyAt === null ? null : new Date(row.readyAt),
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
    rowVersion: row.rowVersion,
    buildPending: row.buildPending,
    buildAttempt: row.buildAttempt
})

/** A release's changes as one JSON list, read by the statement that reads its row. */
const changeList = sql<string>`(
    SELECT json_group_array(json_object(
        'position', c.position, 'sha', c.sha, 'message', c.message, 'authorName', c.author_name,
        'authorLogin', c.author_login, 'prNumber', c.pr_number, 'prUrl', c.pr_url,
        'issueKeys', json(c.issue_keys), 'committedAt', c.committed_at))
    FROM change AS c WHERE c.release_id = release.id)`

type ListedRow = Omit<KeptChange, 'committedAt'> & { position: number; committedAt: string | null }

const toRecord = ({ changes, ...row }: Row & { changes: string }): ReleaseRecord => ({
    ...toSummary(row),
    changes: (JSON.parse(changes) as ListedRow[])
        .sort((a, b) => a.position - b.position)
        .map(({ position: _at, committedAt, ...change }) => ({
            ...change,
            committedAt: committedAt === null ? null : new Date(committedAt)
        }))
})

/** The release columns a change sets; undefined fields are left alone. */
function changeColumns(set: ReleaseChanges): Partial<typeof release.$inferInsert> {
    const columns: Partial<typeof release.$inferInsert> = {
        status: set.status,
        source: set.source,
        version: set.version === undefined ? undefined : JSON.stringify(set.version),
        versionSort: set.versionSort,
        commitSha: set.commitSha,
        ref: set.ref,
        url: set.url,
        fields: set.fields === undefined ? undefined : JSON.stringify(set.fields),
        authors: set.authors === undefined ? undefined : JSON.stringify(set.authors),
        revision: set.revision,
        configRevisionId: set.configRevisionId,
        announcedBy: set.announcedBy,
        enrichedAt: set.enrichedAt === undefined ? undefined : null,
        readyAt: set.readyAt === undefined ? undefined : isoOrNull(set.readyAt),
        supersededBy: set.supersededBy,
        buildPending: set.buildPending,
        buildAttempt: set.buildAttempt,
        changesCount: set.changesCount,
        buildUrl: set.buildUrl
    }

    return Object.fromEntries(Object.entries(columns).filter(([, value]) => value !== undefined))
}

/** True only inside the atomic group of the call that wrote this token. */
const ownedBy = (releaseId: string, token: string) =>
    sql`EXISTS (SELECT 1 FROM release WHERE id = ${releaseId} AND op_token = ${token})`

/** The rows of a release's changes, written only by the atomic group that owns the release. */
function changeRowsIf(releaseId: string, changes: readonly KeptChange[], token: string): Statement[] {
    // One parameter for the whole list: D1 takes 100 to a statement.
    const rows = JSON.stringify(
        changes.map((change, position) => ({ ...change, id: crypto.randomUUID(), position }))
    )

    return [
        (db) =>
            db.run(sql`
                INSERT INTO change (id, org_id, release_id, position, sha, author_name, author_login, message,
                                    pr_number, pr_url, issue_keys, committed_at)
                SELECT json_extract(sent.value, '$.id'), release.org_id, release.id,
                       json_extract(sent.value, '$.position'), json_extract(sent.value, '$.sha'),
                       json_extract(sent.value, '$.authorName'), json_extract(sent.value, '$.authorLogin'),
                       json_extract(sent.value, '$.message'), json_extract(sent.value, '$.prNumber'),
                       json_extract(sent.value, '$.prUrl'), json_extract(sent.value, '$.issueKeys'),
                       json_extract(sent.value, '$.committedAt')
                FROM release, json_each(${rows}) AS sent
                WHERE release.id = ${releaseId} AND release.op_token = ${token}`)
    ]
}

/** The list is replaced whole. */
const dropChangesIf =
    (releaseId: string, token: string): Statement =>
    (db) =>
        db.run(sql`DELETE FROM change WHERE release_id = ${releaseId} AND ${ownedBy(releaseId, token)}`)

function eventsIf(releaseId: string, events: readonly NewReleaseEvent[], now: Date, token: string) {
    return events.map(
        (event): Statement =>
            (db) =>
                db.run(sql`
                    INSERT INTO release_event (org_id, release_id, type, payload, actor, created_at)
                    SELECT org_id, id, ${event.type}, ${JSON.stringify(event.payload ?? {})}, ${event.actor}, ${iso(now)}
                    FROM release WHERE id = ${releaseId} AND op_token = ${token}`)
    )
}

/**
 * Older ready releases of the same project and type that no run deployed (03 §7.7): older by version, so
 * a late hotfix on an older line leaves the newer releases alone, and on an equal version (build metadata,
 * a calver day without MICRO) by when they were announced. Only when the written release is ready.
 */
const supersededBy = (releaseId: string, token: string) => sql`
    SELECT prev.id FROM release AS prev, release AS cur
    WHERE cur.id = ${releaseId} AND cur.op_token = ${token} AND cur.status = 'ready'
      AND prev.project_id = cur.project_id AND prev.release_type_id = cur.release_type_id
      AND prev.status = 'ready' AND prev.id <> cur.id
      AND ${releaseOlder('prev', 'cur')}
      AND NOT EXISTS (SELECT 1 FROM run WHERE run.release_id = prev.id AND run.status = 'succeeded')`

function supersedeIf(releaseId: string, now: Date, token: string): Statement[] {
    const at = iso(now)

    return [
        // Events first: after the update, the releases are no longer ready and the query finds nothing.
        (db) =>
            db.run(sql`
                INSERT INTO release_event (org_id, release_id, type, payload, actor, created_at)
                SELECT org_id, id, 'superseded', ${JSON.stringify({ supersededBy: releaseId })}, 'system', ${at}
                FROM release WHERE id IN (${supersededBy(releaseId, token)})`),
        (db) =>
            db.run(sql`
                UPDATE release SET status = 'superseded', superseded_by = ${releaseId}, updated_at = ${at},
                                   row_version = row_version + 1, op_token = ${token}
                WHERE id IN (${supersededBy(releaseId, token)})`)
    ]
}

/** Runs of the release that had not started become expired, each with a status_changed event (10 §14). */
function expireRunsIf(
    releaseId: string,
    reason: NonNullable<ReleaseUpdate['expireOpenRuns']>,
    now: Date,
    token: string
): Statement[] {
    // The event goes in first, while the run still has the times this is computed from.
    const finished = expiryTime(sql`${iso(now)}`)
    const open: SQL = sql`release_id = ${releaseId} AND status IN (${unstartedRunList}) AND ${ownedBy(releaseId, token)}`

    return [
        (db) =>
            db.run(sql`
                INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
                SELECT org_id, id, 'status_changed', status, 'expired',
                       json_object('reason', ${reason},
                                   'releaseRevision', (SELECT revision FROM release WHERE id = ${releaseId})),
                       'system', ${finished}
                FROM run WHERE ${open}`),
        (db) =>
            db.run(sql`
                UPDATE run SET status = 'expired', finished_at = ${finished}, updated_at = ${finished},
                               version = version + 1, op_token = ${token}
                WHERE ${open}`)
    ]
}

/**
 * The lowest ready release of `prev`'s type above it that became ready after `prev` did, so it would have
 * superseded `prev` on its own: what supersedes `prev` now, if anything.
 */
const newerReady = (prev: string) => sql.raw(newerReadyText(prev, true))

const undeployed = (prev: string) => sql.raw(undeployedText(prev))

/**
 * Releases whose place this write gives back: the written release once it is not ready, and each release
 * the restore put back to building (it keeps `superseded_by`), which hands back what it superseded in turn
 * (03 D-03.32). Only inside this write's own group: the written release still carries its token.
 */
const goneText = (releaseId: string, token: string) => sql`
    SELECT gone.id FROM release AS gone, release AS cur
    WHERE cur.id = ${releaseId} AND cur.op_token = ${token} AND cur.status <> 'ready'
      AND (gone.id = cur.id
           OR (gone.op_token = ${token} AND gone.status = 'building' AND gone.superseded_by IS NOT NULL))`

/**
 * One level of a restore: what the releases that left their place (`goneText`) superseded is back, unless
 * it was never deployed and a newer ready release of its type is there, which supersedes it instead
 * (03 §7.7). Run once per level, each after the one above, so a level sees what the last made ready.
 */
function restoreLevel(releaseId: string, now: Date, token: string, repoints: boolean): Statement[] {
    const at = iso(now)
    // Handed to a newer one instead of restored; never while the type does not supersede.
    const handed = repoints
        ? sql`(${undeployed('prev')} AND ${newerReady('prev')} IS NOT NULL)`
        : sql`(1 = 0)`
    const supersededByIt = (repoint: boolean) => sql`
        SELECT prev.id FROM release AS prev
        WHERE prev.status = 'superseded' AND prev.superseded_by IN (${goneText(releaseId, token)})
          AND ${repoint ? sql`` : sql`NOT`} ${handed}`

    return [
        (db) =>
            db.run(sql`
                INSERT INTO release_event (org_id, release_id, type, payload, actor, created_at)
                SELECT org_id, id, 'restored',
                       json_object('wasSupersededBy', superseded_by,
                                   'status', CASE WHEN build_pending = 1 THEN 'building' ELSE 'ready' END),
                       'system', ${at}
                FROM release WHERE id IN (${supersededByIt(false)})`),
        (db) =>
            db.run(sql`
                INSERT INTO release_event (org_id, release_id, type, payload, actor, created_at)
                SELECT org_id, id, 'superseded', json_object('supersededBy', ${newerReady('release')}), 'system', ${at}
                FROM release WHERE id IN (${supersededByIt(true)})`),
        (db) =>
            db.run(sql`
                UPDATE release SET superseded_by = ${newerReady('release')}, updated_at = ${at},
                                   row_version = row_version + 1, op_token = ${token}
                WHERE id IN (${supersededByIt(true)})`),
        (db) =>
            db.run(sql`
                UPDATE release SET status = CASE WHEN build_pending = 1 THEN 'building' ELSE 'ready' END,
                                   -- Back to building, it still remembers what took its place (03 D-03.30).
                                   superseded_by = CASE WHEN build_pending = 1 THEN superseded_by END,
                                   build_pending = 0, updated_at = ${at},
                                   row_version = row_version + 1,
                                   op_token = ${token}
                WHERE id IN (${supersededByIt(false)})`)
    ]
}

/** `levels` levels of a restore: one per release that could be put back to building, plus the first. */
const restoreIf = (releaseId: string, now: Date, token: string, repoints: boolean, levels: number) =>
    Array.from({ length: levels }, () => restoreLevel(releaseId, now, token, repoints)).flat()

/**
 * A card job for each other release this write superseded or restored: they carry its token now, and their
 * cards must stop or start offering actions. Only releases of the written one's project and type can. Each
 * job id is the write's seed (an IdGenerator id) with its last 12 hex digits replaced by the id of the event
 * this write gave that release, its latest: event ids never repeat, so neither do job ids, and tests replay.
 */
function cardsIf(releaseId: string, seed: string, now: Date, token: string): Statement {
    const at = iso(now)

    return (db) =>
        db.run(sql`
            INSERT INTO job (id, org_id, type, payload, status, priority, run_at, max_attempts, dedupe_key, created_at, updated_at)
            SELECT substr(${seed}, 1, 24) || printf('%012x', ev.id), other.org_id, ${RELEASE_CARD_JOB},
                   json_object('releaseId', other.id), 'pending', 0, ${at}, 5, NULL, ${at}, ${at}
            FROM release AS cur
            JOIN release AS other
              ON other.project_id = cur.project_id AND other.release_type_id = cur.release_type_id
            JOIN release_event AS ev
              ON ev.id = (SELECT max(latest.id) FROM release_event AS latest WHERE latest.release_id = other.id)
            WHERE cur.id = ${releaseId} AND other.op_token = ${token} AND other.id <> cur.id
              -- A follow-up group of the same write (restoreRest) carded the earlier ones already.
              AND NOT EXISTS (SELECT 1 FROM job WHERE job.id = substr(${seed}, 1, 24) || printf('%012x', ev.id))`)
}

/**
 * The written release is ready again after it was superseded once: behind a newer ready release, if one is
 * there and it was never deployed, else no longer superseded by anything (ReleaseWrite.resupersede).
 */
function resupersedeIf(releaseId: string, now: Date, token: string): Statement[] {
    const at = iso(now)
    // Only one ready after it first was: an older one ready before it would not have superseded it then.
    const newer = sql.raw(newerReadyText('release', true))
    const behind = sql`id = ${releaseId} AND op_token = ${token} AND status = 'ready' AND superseded_by IS NOT NULL
        AND ${sql.raw(undeployedText('release'))} AND ${newer} IS NOT NULL`

    return [
        (db) =>
            db.run(sql`
                INSERT INTO release_event (org_id, release_id, type, payload, actor, created_at)
                SELECT org_id, id, 'superseded', json_object('supersededBy', ${newer}), 'system', ${at}
                FROM release WHERE ${behind}`),
        (db) =>
            db.run(sql`
                UPDATE release SET status = 'superseded', superseded_by = ${newer}
                WHERE ${behind}`),
        (db) =>
            db.run(sql`
                UPDATE release SET superseded_by = NULL
                WHERE id = ${releaseId} AND op_token = ${token} AND status = 'ready'`)
    ]
}

function sideEffects(
    releaseId: string,
    write: ReleaseWrite,
    now: Date,
    token: string,
    restoreLevels: number
): Statement[] {
    const seed = cardSeedOf(write)

    return [
        ...eventsIf(releaseId, write.events, now, token),
        ...(write.resupersede ? resupersedeIf(releaseId, now, token) : []),
        ...(write.supersede ? supersedeIf(releaseId, now, token) : []),
        ...(write.restore
            ? restoreIf(releaseId, now, token, write.restoreRepoints !== false, restoreLevels)
            : []),
        ...(seed ? [cardsIf(releaseId, seed, now, token)] : []),
        ...write.jobs.map((item) => jobIf(item, ownedBy(releaseId, token)))
    ]
}

export function createSqliteReleaseStore(driver: SqliteDriver): ReleaseStore {
    const { db } = driver

    const withChanges = { ...getColumns(release), changes: changeList }

    const getRelease = async (scope: OrgScope, id: string) => {
        const [row] = await db
            .select(withChanges)
            .from(release)
            .where(and(eq(release.orgId, scope.orgId), eq(release.id, id)))
            .limit(1)

        return row && toRecord(row)
    }

    const getReleaseSummary = async (scope: OrgScope, id: string) => {
        const [row] = await db
            .select()
            .from(release)
            .where(and(eq(release.orgId, scope.orgId), eq(release.id, id)))
            .limit(1)

        return row && toSummary(row)
    }

    const findRelease = async (scope: OrgScope, projectId: string, releaseTypeId: string, tag: string) => {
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

    /** Superseded releases of `id`'s type whose rebuild is pending: how deep a restore can go. */
    const pendingRebuilds = async (id: string) => {
        const [row] = await db.all<{ count: number }>(sql`
            SELECT count(*) AS count FROM release AS p, release AS cur
            WHERE cur.id = ${id} AND p.project_id = cur.project_id AND p.release_type_id = cur.release_type_id
              AND p.status = 'superseded' AND p.build_pending = 1`)

        return Number(row?.count ?? 0)
    }

    /**
     * A release became pending after `pendingRebuilds` counted, so the group ran a level short: run the
     * levels left, each a group of its own under the same token, until nothing the write gave back is
     * still superseded by a release that left its place.
     */
    const restoreRest = async (id: string, write: ReleaseWrite, now: Date, token: string) => {
        const seed = cardSeedOf(write) as string

        for (let level = 0; ; level += 1) {
            const [left] = await db.all(sql`
                SELECT 1 FROM release AS prev
                WHERE prev.status = 'superseded' AND prev.superseded_by IN (${goneText(id, token)})
                LIMIT 1`)

            if (!left) {
                return
            }

            if (level >= MAX_RESTORE_FOLLOW_UPS) {
                throw new Error(
                    `Restoring the releases release ${id} superseded did not finish after ${level} more levels`
                )
            }

            await driver.atomic([
                ...restoreLevel(id, now, token, write.restoreRepoints !== false),
                cardsIf(id, seed, now, token)
            ])
        }
    }

    return {
        getRelease,
        getReleaseSummary,
        findRelease,

        async createRelease(input: NewRelease, write: ReleaseWrite): Promise<CreateReleaseResult> {
            assertReleaseIds(input)
            cardSeedOf(write)

            const token = crypto.randomUUID()
            const at = iso(input.createdAt)
            const insert: Statement = (db) =>
                db
                    .insert(release)
                    .values({
                        id: input.id,
                        orgId: input.orgId,
                        projectId: input.projectId,
                        releaseTypeId: input.releaseTypeId,
                        tag: input.tag,
                        version: JSON.stringify(input.version),
                        versionSort: input.versionSort,
                        commitSha: input.commitSha,
                        ref: input.ref,
                        url: input.url,
                        status: input.status,
                        source: input.source,
                        fields: JSON.stringify(input.fields),
                        authors: JSON.stringify(input.authors ?? []),
                        changesCount: input.changesCount ?? 0,
                        buildUrl: input.buildUrl ?? null,
                        revision: input.revision,
                        configRevisionId: input.configRevisionId,
                        announcedBy: input.announcedBy,
                        opToken: token,
                        readyAt: isoOrNull(input.readyAt),
                        buildAttempt: input.buildAttempt ?? null,
                        createdAt: at,
                        updatedAt: at
                    })
                    .onConflictDoNothing()

            const [inserted] = await driver.atomic([
                insert,
                ...(input.changes?.length ? changeRowsIf(input.id, input.changes, token) : []),
                ...sideEffects(input.id, write, input.createdAt, token, 1)
            ])

            if (inserted === 1) {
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

            const token = crypto.randomUUID()
            const update: Statement = (db) =>
                db
                    .update(release)
                    .set({
                        ...changeColumns(set),
                        opToken: token,
                        updatedAt: iso(now),
                        rowVersion: sql`${release.rowVersion} + 1`
                    })
                    .where(
                        and(
                            eq(release.orgId, scope.orgId),
                            eq(release.id, id),
                            eq(release.rowVersion, expected.rowVersion)
                        )
                    )

            // One restore level for each release that a restore could put back to building, so the whole chain
            // goes in this one group (03 D-03.32); restoreRest finishes it if one became pending since.
            const levels = write.restore ? (await pendingRebuilds(id)) + 1 : 1
            const [updated] = await driver.atomic([
                update,
                ...(set.changes ? [dropChangesIf(id, token)] : []),
                ...(set.changes?.length ? changeRowsIf(id, set.changes, token) : []),
                ...(expireOpenRuns ? expireRunsIf(id, expireOpenRuns, now, token) : []),
                ...sideEffects(id, write, now, token, levels)
            ])

            if (updated === 1 && write.restore) {
                await restoreRest(id, write, now, token)
            }

            const record = updated === 1 ? await getRelease(scope, id) : undefined
            if (!record || !expireOpenRuns) return record
            const expired = await db.all<{ id: string }>(sql`SELECT id FROM run
                WHERE release_id = ${id} AND op_token = ${token} AND status = 'expired'`)

            return expired.length > 0 ? { ...record, expired: expired.map((row) => row.id) } : record
        },

        async listReleases(scope: OrgScope, query: ReleaseListQuery): Promise<ReleaseSummary[]> {
            const { after } = query

            // As on Postgres, where ids are uuids: Grant writes them lowercase, and compares them so.
            if (after && !isUuid(after.id)) {
                return []
            }
            const at = after && iso(after.createdAt)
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
                        // lower() folds A to Z only, as Postgres's does under "C".
                        query.search === undefined
                            ? undefined
                            : sql`instr(lower(${release.tag}), lower(${query.search})) > 0`,
                        after === undefined
                            ? undefined
                            : or(
                                  sql`${release.createdAt} < ${at}`,
                                  and(
                                      eq(release.createdAt, at as string),
                                      sql`${release.id} < ${sameId(after.id)}`
                                  )
                              )
                    )
                )
                .orderBy(desc(release.createdAt), desc(release.id))
                .limit(query.limit)

            return rows.map(toSummary)
        },

        async listLatestReleases(scope, { projectId, releaseTypeIds, limit }) {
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
                .orderBy(desc(release.createdAt), desc(release.id))
                .limit(limit)

            return rows.map(toRecord)
        },

        async getReleaseNewsAt(scope: OrgScope, id: string) {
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

            return row && new Date(row.createdAt)
        },

        async addExternalResult({ orgId }, releaseId, result, actor, now, takenSince) {
            if (!isUuid(releaseId)) return false
            const payload = JSON.stringify(result)
            const [added] = await driver.atomic([
                (db) =>
                    db.run(sql`
                        INSERT INTO release_event (org_id, release_id, type, payload, actor, created_at)
                        SELECT org_id, id, 'external_result', ${payload}, ${actor}, ${iso(now)} FROM release
                        WHERE id = ${sameId(releaseId)} AND org_id = ${orgId}
                            AND NOT EXISTS (SELECT 1 FROM release_event AS told WHERE told.release_id = release.id
                                AND told.type = 'external_result' AND told.created_at >= ${iso(takenSince)}
                                AND json_extract(told.payload, '$.report') = ${result.report})`)
            ])

            return added === 1
        },

        async listReleaseEvents(
            scope: OrgScope,
            releaseId: string,
            page?: { last: number }
        ): Promise<ReleaseEventRow[]> {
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
                payload: JSON.parse(row.payload) as Record<string, unknown>,
                createdAt: new Date(row.createdAt)
            }))
        }
    }
}
