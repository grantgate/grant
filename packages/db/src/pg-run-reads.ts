// SPDX-License-Identifier: Apache-2.0
// RunReadStore on Postgres (.plan/10 §14). Ids are uuid columns here: anything else is not found, as on SQLite
// and D1.

import type { RunStatus } from '@grantgate/config-model'
import type { ExternalRunRef, RunResult } from '@grantgate/core'
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, or, type SQL, sql } from 'drizzle-orm'
import { isUuid } from './config-store.ts'
import { type DeploymentRunRow, deploymentRun, pgDeploymentRuns } from './deployment-runs.ts'
import type { PgDb } from './pg-store.ts'
import {
    approvalsGiven,
    byRelease,
    isEventCursor,
    isRunNumber,
    keepsToken,
    type ListedRun,
    namesNothing,
    pageStart,
    type RunDecisionRow,
    type RunListQuery,
    type RunReadStore,
    type RunRef,
    reportedBack,
    requestersIn,
    storedError,
    unfinishedOf
} from './run-reads.ts'
import { approval, project, release, run, runEvent } from './schema/pg.ts'
import { authUser } from './schema/pg-auth.ts'
import type { RunEventRow, RunSource } from './store.ts'

const listed = {
    id: run.id,
    number: run.number,
    status: run.status,
    projectId: run.projectId,
    projectSlug: project.slug,
    projectName: project.name,
    actionId: run.actionId,
    environmentId: run.environmentId,
    releaseId: run.releaseId,
    releaseTag: release.tag,
    releaseVersion: release.version,
    releaseRevision: run.releaseRevision,
    actorId: run.actorId,
    source: run.source,
    configRevisionId: run.configRevisionId,
    approvalsRequired: run.approvalsRequired,
    approvalsGiven,
    dispatchUncertain: run.dispatchUncertain,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    updatedAt: run.updatedAt,
    expiresAt: run.expiresAt,
    externalRef: run.externalRef,
    keepsToken,
    reportedBack,
    errorCode: sql<unknown>`run.result -> 'error' ->> 'code'`,
    errorStatus: sql<unknown>`run.result -> 'error' -> 'providerStatus'`
}
const viewed = {
    ...listed,
    currentReleaseRevision: release.revision,
    commitSha: release.commitSha,
    inputs: run.inputs,
    reason: run.reason,
    timeoutAt: run.timeoutAt,
    result: run.result,
    executorState: run.executorState
}

const inItsProject = and(eq(project.id, run.projectId), eq(project.orgId, run.orgId))
const itsRelease = and(
    eq(release.id, run.releaseId),
    eq(release.projectId, run.projectId),
    eq(release.orgId, run.orgId)
)

/**
 * Newest first, written as `run_release` and `run_project_recent` are made. `created_at` is never null, so the
 * order is the same as with `DESC` alone, but that puts nulls first, which neither index does: Postgres then
 * reads and sorts every run of the release or project to give one page.
 */
const newestFirst = sql`${run.createdAt} DESC NULLS LAST`

function toListed(row: Record<keyof typeof listed, unknown>): ListedRun {
    const text = (key: keyof typeof listed) => row[key] as string
    const optional = (key: keyof typeof listed) => row[key] as string | null
    const date = (key: keyof typeof listed) => row[key] as Date | null

    return {
        id: text('id'),
        number: row.number as number,
        status: text('status') as RunStatus,
        project: { id: text('projectId'), slug: text('projectSlug'), name: text('projectName') },
        actionId: text('actionId'),
        environmentId: optional('environmentId'),
        release: {
            id: text('releaseId'),
            tag: optional('releaseTag'),
            version: (row.releaseVersion as { raw: string } | null)?.raw ?? null
        },
        releaseRevision: row.releaseRevision as number | null,
        actorId: text('actorId'),
        source: text('source') as RunSource,
        configRevisionId: optional('configRevisionId'),
        approvalsRequired: row.approvalsRequired as number,
        approvalsGiven: row.approvalsGiven as number,
        dispatchUncertain: row.dispatchUncertain as boolean,
        createdAt: row.createdAt as Date,
        startedAt: date('startedAt'),
        finishedAt: date('finishedAt'),
        updatedAt: row.updatedAt as Date,
        expiresAt: date('expiresAt'),
        externalRef: row.externalRef as ExternalRunRef | null,
        keepsToken: row.keepsToken as boolean,
        reportedBack: row.reportedBack as boolean,
        ...storedError(row.errorCode, row.errorStatus)
    }
}

/** What the list asks of a run's row. */
function matching(orgId: string, query: RunListQuery): SQL | undefined {
    const { since } = query
    const { after, until } = pageStart(query)

    return and(
        eq(run.orgId, orgId),
        ...(query.projectId === undefined
            ? // Written out, so that the partial index of the waiting runs serves it.
              [sql`run.status = 'awaiting_approval' AND run.expires_at IS NOT NULL`]
            : [
                  eq(run.projectId, query.projectId),
                  query.statuses && inArray(run.status, [...query.statuses]),
                  query.actionId === undefined ? undefined : eq(run.actionId, query.actionId),
                  query.environmentId === undefined ? undefined : eq(run.environmentId, query.environmentId),
                  query.releaseId === undefined ? undefined : eq(run.releaseId, query.releaseId),
                  query.sources && inArray(run.source, [...query.sources]),
                  query.actorId === undefined ? undefined : eq(run.actorId, query.actorId)
              ]),
        // As the cursor below: bounds of the index the runs are read off, not tests of each row.
        since && sql`run.created_at >= ${since.toISOString()}`,
        until && sql`run.created_at < ${until.toISOString()}`,
        ...(after
            ? [
                  // The first line is what lets the index start at the cursor.
                  sql`run.created_at <= ${after.createdAt.toISOString()}`,
                  or(sql`run.created_at < ${after.createdAt.toISOString()}`, sql`run.id < ${after.id}`)
              ]
            : [])
    )
}

const referred = (ref: RunRef) =>
    'id' in ref ? eq(run.id, ref.id) : and(eq(run.projectId, ref.projectId), eq(run.number, ref.number))

const toRunEvent = ({ orgId: _org, ...row }: typeof runEvent.$inferSelect): RunEventRow => ({
    ...row,
    type: row.type as RunEventRow['type'],
    fromStatus: row.fromStatus as RunEventRow['fromStatus'],
    toStatus: row.toStatus as RunEventRow['toStatus'],
    payload: row.payload as Record<string, unknown>
})

export function createPgRunReadStore(db: PgDb): RunReadStore {
    return {
        async listRuns({ orgId }, query) {
            const ids = [orgId, query.projectId, query.releaseId, query.after?.id].filter(
                (id) => id !== undefined
            )
            if (!ids.every(isUuid) || namesNothing(query)) return []
            const rows = await db
                .select(listed)
                .from(run)
                .innerJoin(project, inItsProject)
                .leftJoin(release, itsRelease)
                .where(matching(orgId, query))
                .orderBy(newestFirst, desc(run.id))
                .limit(query.limit)

            return rows.map(toListed)
        },

        async listFailedRunsBy({ orgId }, actorId, { since, createdSince, limit }) {
            if (!isUuid(orgId) || actorId.includes('\u0000')) return []
            const rows = await db
                .select(listed)
                .from(run)
                .innerJoin(project, inItsProject)
                .leftJoin(release, itsRelease)
                .where(
                    and(
                        eq(run.orgId, orgId),
                        eq(run.actorId, actorId),
                        isNull(project.archivedAt),
                        // Written out, so that the partial index `run_failed_by` serves it.
                        sql`run.status IN ('failed', 'timed_out', 'dispatch_failed')`,
                        // It finished after it was asked for: this is what bounds the read of the index.
                        sql`run.finished_at >= ${createdSince.toISOString()}`,
                        sql`run.created_at >= ${createdSince.toISOString()}`,
                        // The write that recorded the failure: a provider's own time may be long before it.
                        sql`run.updated_at >= ${since.toISOString()}`
                    )
                )
                .orderBy(asc(run.updatedAt), asc(run.id))
                .limit(limit)

            return rows.map(toListed)
        },

        async listWaitingRuns({ orgId }, limit) {
            if (!isUuid(orgId)) return []
            const rows = await db
                .select(listed)
                .from(run)
                .innerJoin(project, inItsProject)
                .leftJoin(release, itsRelease)
                .where(
                    and(
                        eq(run.orgId, orgId),
                        isNull(project.archivedAt),
                        // Written out, so that the partial index `run_waiting` serves it.
                        sql`run.status = 'awaiting_approval' AND run.expires_at IS NOT NULL`
                    )
                )
                // `run_waiting` read from its end.
                .orderBy(sql`run.created_at ASC NULLS FIRST`, asc(run.id))
                .limit(limit)

            return rows.map(toListed)
        },

        async listActiveRuns({ orgId }, limit, { actorId, oldestFirst = false } = {}) {
            if (!isUuid(orgId) || actorId?.includes('\u0000')) return []
            const order = oldestFirst ? [asc(run.createdAt), asc(run.id)] : [newestFirst, desc(run.id)]
            const rows = await db
                .select(listed)
                .from(run)
                .innerJoin(project, inItsProject)
                .leftJoin(release, itsRelease)
                .where(
                    and(
                        eq(run.orgId, orgId),
                        isNull(project.archivedAt),
                        // Written out, so that the partial index `run_reconcile` serves it.
                        sql`run.status IN ('queued', 'running')`,
                        actorId === undefined ? undefined : eq(run.actorId, actorId)
                    )
                )
                .orderBy(...order)
                .limit(limit)

            return rows.map(toListed)
        },

        async listPlaceRuns({ orgId }, places) {
            const asked = places.filter(({ projectId }) => isUuid(projectId))
            if (!isUuid(orgId) || !asked.length) return []
            const place = sql`unnest(${sql.param(asked.map(({ projectId }) => projectId))}::uuid[],
                ${sql.param(asked.map(({ environmentId }) => environmentId))}::text[])
                AS place(project_id, environment_id)`
            const here = [
                eq(run.orgId, orgId),
                sql`run.project_id = place.project_id`,
                sql`run.environment_id = place.environment_id`
            ]
            const succeeded = db
                .select({
                    succeededId: sql<string | null>`run.id`.as('succeeded_id'),
                    succeededNumber: sql<number | null>`run.number`.as('succeeded_number'),
                    finishedAt: run.finishedAt,
                    releaseId: run.releaseId,
                    releaseRevision: run.releaseRevision
                })
                .from(run)
                // Its predicate is written out, so that the partial index `run_succeeded` serves it.
                .where(and(...here, sql`run.status = 'succeeded' AND run.finished_at IS NOT NULL`))
                .orderBy(desc(run.finishedAt), desc(run.number))
                .limit(1)
                .as('succeeded')
            const newest = db
                .select({
                    id: run.id,
                    number: run.number,
                    status: run.status,
                    createdAt: run.createdAt
                })
                .from(run)
                .where(and(...here))
                // As `run_place_recent` is ordered.
                .orderBy(newestFirst, sql`${run.id} DESC NULLS LAST`)
                .limit(1)
                .as('newest')
            const rows = await db
                .select({
                    projectId: sql<string>`place.project_id`,
                    environmentId: sql<string>`place.environment_id`,
                    succeededId: succeeded.succeededId,
                    succeededNumber: succeeded.succeededNumber,
                    finishedAt: succeeded.finishedAt,
                    releaseId: succeeded.releaseId,
                    releaseRevision: succeeded.releaseRevision,
                    tag: release.tag,
                    version: release.version,
                    newestId: newest.id,
                    newestNumber: newest.number,
                    status: newest.status,
                    createdAt: newest.createdAt
                })
                .from(place)
                .leftJoinLateral(succeeded, sql`true`)
                // A place with no run has no row.
                .crossJoinLateral(newest)
                .leftJoin(release, and(eq(release.id, succeeded.releaseId), eq(release.orgId, orgId)))

            return rows.map((row) => ({
                projectId: row.projectId,
                environmentId: row.environmentId,
                lastSucceeded: row.succeededId
                    ? {
                          run: {
                              id: row.succeededId,
                              number: row.succeededNumber as number,
                              finishedAt: row.finishedAt as Date,
                              releaseRevision: row.releaseRevision
                          },
                          release: {
                              id: row.releaseId as string,
                              tag: row.tag,
                              version: (row.version as { raw: string } | null)?.raw ?? null
                          }
                      }
                    : null,
                newest: {
                    id: row.newestId,
                    number: row.newestNumber,
                    status: row.status as RunStatus,
                    createdAt: row.createdAt
                }
            }))
        },

        async listRequesters({ orgId }, projectId, bounds) {
            if (!isUuid(orgId) || !isUuid(projectId)) return requestersIn([], bounds)
            const rows = await db
                .select({ actorId: run.actorId })
                .from(run)
                .where(and(eq(run.orgId, orgId), eq(run.projectId, projectId)))
                .orderBy(newestFirst, desc(run.id))
                .limit(bounds.look + 1)

            return requestersIn(rows, bounds)
        },

        async findLastSucceeded({ orgId }, projectId, environmentIds) {
            if (!isUuid(orgId) || !isUuid(projectId) || !environmentIds.length) return []
            const asked = sql`unnest(${sql.param([...new Set(environmentIds)])}::text[]) AS asked(environment_id)`
            // One run of each environment: the last that `run_succeeded` holds of it. Its predicate is
            // written out, so that the partial index serves it.
            const newest = db
                .select({
                    environmentId: run.environmentId,
                    id: run.id,
                    number: run.number,
                    finishedAt: run.finishedAt,
                    releaseId: run.releaseId,
                    releaseRevision: run.releaseRevision,
                    projectId: run.projectId,
                    orgId: run.orgId
                })
                .from(run)
                .where(
                    and(
                        eq(run.orgId, orgId),
                        eq(run.projectId, projectId),
                        sql`${run.environmentId} = asked.environment_id`,
                        sql`run.status = 'succeeded' AND run.finished_at IS NOT NULL`
                    )
                )
                .orderBy(desc(run.finishedAt), desc(run.number))
                .limit(1)
                .as('newest')
            const rows = await db
                .select({
                    environmentId: newest.environmentId,
                    id: newest.id,
                    number: newest.number,
                    finishedAt: newest.finishedAt,
                    releaseId: newest.releaseId,
                    releaseRevision: newest.releaseRevision,
                    tag: release.tag,
                    version: release.version
                })
                .from(asked)
                .crossJoinLateral(newest)
                .leftJoin(
                    release,
                    and(
                        eq(release.id, newest.releaseId),
                        eq(release.projectId, newest.projectId),
                        eq(release.orgId, newest.orgId)
                    )
                )

            return rows.map((row) => ({
                environmentId: row.environmentId as string,
                run: {
                    id: row.id,
                    number: row.number,
                    finishedAt: row.finishedAt as Date,
                    releaseRevision: row.releaseRevision
                },
                release: {
                    id: row.releaseId,
                    tag: row.tag,
                    version: (row.version as { raw: string } | null)?.raw ?? null
                }
            }))
        },

        async listReportableRuns({ orgId }, releaseId, limit) {
            if (!isUuid(orgId) || !isUuid(releaseId)) return []
            const rows = await db
                .select({ id: run.id, createdAt: run.createdAt })
                .from(run)
                .where(
                    and(
                        eq(run.orgId, orgId),
                        eq(run.releaseId, releaseId),
                        or(isNotNull(run.callbackTokenHash), eq(run.status, 'running'))
                    )
                )
                .orderBy(newestFirst, desc(run.id))
                .limit(limit)

            return rows
        },

        async listNewestRuns({ orgId }, projectId, releaseIds, look) {
            const asked = releaseIds.filter(isUuid)
            if (!asked.length || !isUuid(orgId) || !isUuid(projectId)) return []
            // For each release, its newest runs off `run_release`, and no more.
            const newest = db
                .select({
                    id: run.id,
                    number: run.number,
                    status: run.status,
                    environmentId: run.environmentId,
                    releaseRevision: run.releaseRevision,
                    configRevisionId: run.configRevisionId,
                    createdAt: run.createdAt
                })
                .from(run)
                .where(
                    and(
                        eq(run.releaseId, release.id),
                        eq(run.orgId, release.orgId),
                        eq(run.projectId, release.projectId)
                    )
                )
                .orderBy(newestFirst, desc(run.id))
                .limit(look + 1)
                .as('newest')
            const looked = db
                .select({
                    // By another name than the run's own `id`, or the two cannot be told apart.
                    releaseId: sql<string>`${release.id}`.as('release_id'),
                    id: newest.id,
                    number: newest.number,
                    status: newest.status,
                    environmentId: newest.environmentId,
                    releaseRevision: newest.releaseRevision,
                    configRevisionId: newest.configRevisionId,
                    otherBuild:
                        sql<number>`CASE WHEN ${newest.releaseRevision} = ${release.revision} THEN 0 ELSE 1 END`.as(
                            'other_build'
                        ),
                    age: sql<number>`row_number() OVER (PARTITION BY ${release.id}
                        ORDER BY ${newest.createdAt} DESC, ${newest.id} DESC)`.as('age'),
                    read: sql`count(*) OVER (PARTITION BY ${release.id})`.mapWith(Number).as('read')
                })
                .from(release)
                .crossJoinLateral(newest)
                .where(
                    and(
                        inArray(release.id, asked),
                        eq(release.orgId, orgId),
                        eq(release.projectId, projectId)
                    )
                )
                .as('looked')
            // The one read past `look` only says that there are older ones: it is no run of the answer.
            const ranked = db
                .select({
                    releaseId: looked.releaseId,
                    id: looked.id,
                    number: looked.number,
                    status: looked.status,
                    environmentId: looked.environmentId,
                    releaseRevision: looked.releaseRevision,
                    configRevisionId: looked.configRevisionId,
                    read: looked.read,
                    place: sql<number>`row_number() OVER (PARTITION BY ${looked.releaseId}, ${looked.environmentId}
                        ORDER BY ${looked.otherBuild}, ${looked.number} DESC)`.as('place'),
                    open: unfinishedOf(looked.status, looked.releaseId).as('open')
                })
                .from(looked)
                .where(lte(looked.age, look))
                .as('ranked')
            const rows = await db
                .select()
                .from(ranked)
                .where(eq(ranked.place, 1))
                .orderBy(desc(ranked.number))

            return byRelease(
                rows.map(({ place: _place, ...row }) => ({ ...row, status: row.status as RunStatus })),
                look
            )
        },

        async listDeploymentRuns({ orgId }, projectId, releaseIds, exceptRunId) {
            const asked = releaseIds.filter(isUuid)
            if (!asked.length || !isUuid(orgId) || !isUuid(projectId)) return []
            // What is no uuid names no run, so there is none to leave out.
            const except = exceptRunId !== undefined && isUuid(exceptRunId) ? exceptRunId : undefined
            const { rows } = await db.execute<DeploymentRunRow & Record<string, unknown>>(
                pgDeploymentRuns({ orgId, projectId, releaseIds: asked, exceptRunId: except })
            )

            return rows.map(deploymentRun)
        },

        async viewRun({ orgId }, ref) {
            const known = 'id' in ref ? isUuid(ref.id) : isUuid(ref.projectId) && isRunNumber(ref.number)
            if (!isUuid(orgId) || !known) return undefined
            const [row] = await db
                .select(viewed)
                .from(run)
                .innerJoin(project, inItsProject)
                .leftJoin(release, itsRelease)
                .where(and(eq(run.orgId, orgId), referred(ref)))
                .limit(1)

            return (
                row && {
                    ...toListed(row),
                    currentReleaseRevision: row.currentReleaseRevision,
                    commitSha: row.commitSha,
                    inputs: row.inputs,
                    reason: row.reason,
                    timeoutAt: row.timeoutAt,
                    result: row.result as RunResult | null,
                    executorState: row.executorState as Record<string, unknown> | null
                }
            )
        },

        async listRunDecisions({ orgId }, runId) {
            if (!isUuid(orgId) || !isUuid(runId)) return []
            const rows = await db
                .select({
                    approverId: approval.approverId,
                    kind: approval.kind,
                    decision: approval.decision,
                    comment: approval.comment,
                    source: approval.source,
                    createdAt: approval.createdAt
                })
                .from(approval)
                .where(
                    and(
                        eq(approval.orgId, orgId),
                        eq(approval.subjectType, 'run'),
                        eq(approval.subjectId, runId)
                    )
                )
                .orderBy(asc(approval.createdAt), asc(approval.id))

            return rows as RunDecisionRow[]
        },

        async readRunEvents({ orgId }, runId, page) {
            const after = 'after' in page ? page.after : undefined
            if (!isUuid(orgId) || !isUuid(runId) || (after !== undefined && !isEventCursor(after))) return []
            const rows = await db
                .select()
                .from(runEvent)
                .where(
                    and(
                        eq(runEvent.orgId, orgId),
                        eq(runEvent.runId, runId),
                        after === undefined ? undefined : gt(runEvent.id, after)
                    )
                )
                .orderBy('last' in page ? desc(runEvent.id) : asc(runEvent.id))
                .limit('last' in page ? page.last : page.limit)
            if ('last' in page) rows.reverse()

            return rows.map(toRunEvent)
        },

        async readStatusChange({ orgId }, runId, status) {
            if (!isUuid(orgId) || !isUuid(runId)) return undefined
            const [row] = await db
                .select()
                .from(runEvent)
                .where(
                    and(
                        eq(runEvent.orgId, orgId),
                        eq(runEvent.runId, runId),
                        eq(runEvent.type, 'status_changed'),
                        eq(runEvent.toStatus, status)
                    )
                )
                .orderBy(desc(runEvent.id))
                .limit(1)

            return row && toRunEvent(row)
        },

        async listUserNames(ids) {
            const wanted = [...new Set(ids.filter(isUuid))]
            if (!wanted.length) return []

            return db
                .select({ id: authUser.id, name: authUser.name })
                .from(authUser)
                .where(inArray(authUser.id, wanted))
        },

        async listUserIdentities(ids) {
            const wanted = [...new Set(ids.filter(isUuid))]
            if (!wanted.length) return []
            const email = sql<string | null>`CASE WHEN ${authUser.emailVerified} THEN ${authUser.email} END`

            return db
                .select({ id: authUser.id, name: authUser.name, email })
                .from(authUser)
                .where(inArray(authUser.id, wanted))
        }
    }
}
