// SPDX-License-Identifier: Apache-2.0
// RunReadStore on SQLite, shared by better-sqlite3 and D1 (.plan/10 §14). Nothing here may import Node APIs:
// the D1 entry bundles this file for Workers.

import type { RunStatus } from '@grantgate/config-model'
import type { ExternalRunRef, RunResult } from '@grantgate/core'
import {
    type AnyColumn,
    and,
    asc,
    desc,
    eq,
    gt,
    inArray,
    isNotNull,
    isNull,
    lte,
    or,
    type SQL,
    sql
} from 'drizzle-orm'
import { isUuid, sameId } from './config-store.ts'
import { type DeploymentRunRow, deploymentRun, sqliteDeploymentRuns } from './deployment-runs.ts'
import {
    approvalsGiven,
    byRelease,
    isEventCursor,
    isRunNumber,
    keepsToken,
    type ListedRun,
    namesNothing,
    type PlaceRuns,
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
import { approval, project, release, run, runEvent } from './schema/sqlite.ts'
import { authUser } from './schema/sqlite-auth.ts'
import type { SqliteDriver } from './sqlite-store.ts'
import type { RunEventRow, RunSource } from './store.ts'

/** D1 takes 100 bound values in a query. */
const MAX_BOUND_IDS = 90
/** The length of a time as it is kept, and of a run's number as the matrix pads it to order by both. */
const TIME_CHARS = 24
const NUMBER_DIGITS = 12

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
    // Guarded, as one row a JSON reader cannot take would fail the whole list.
    errorCode: sql<unknown>`CASE WHEN json_valid(run.result) THEN json_extract(run.result, '$.error.code') END`,
    errorStatus: sql<unknown>`CASE WHEN json_valid(run.result)
        THEN json_extract(run.result, '$.error.providerStatus') END`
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
 * The organization of a row, kept off the indexes that lead with it: with no statistics, which Grant never
 * gathers, SQLite would read all of an organization's rows through one instead of the few through another.
 */
const ofOrg = (column: AnyColumn, orgId: string) => sql`+${column} = ${orgId}`

const date = (value: string | null) => (value === null ? null : new Date(value))

/** Null for none, and for text no JSON reader takes. */
function json<T>(value: string | null): T | null {
    if (value === null) return null
    try {
        return JSON.parse(value) as T
    } catch {
        return null
    }
}

function toListed(row: Record<keyof typeof listed, unknown>): ListedRun {
    const text = (key: keyof typeof listed) => row[key] as string
    const optional = (key: keyof typeof listed) => row[key] as string | null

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
            version: json<{ raw: string }>(optional('releaseVersion'))?.raw ?? null
        },
        releaseRevision: row.releaseRevision as number | null,
        actorId: text('actorId'),
        source: text('source') as RunSource,
        configRevisionId: optional('configRevisionId'),
        approvalsRequired: row.approvalsRequired as number,
        approvalsGiven: row.approvalsGiven as number,
        dispatchUncertain: row.dispatchUncertain as boolean,
        createdAt: new Date(text('createdAt')),
        startedAt: date(optional('startedAt')),
        finishedAt: date(optional('finishedAt')),
        updatedAt: new Date(text('updatedAt')),
        expiresAt: date(optional('expiresAt')),
        externalRef: json<ExternalRunRef>(optional('externalRef')),
        keepsToken: row.keepsToken as boolean,
        reportedBack: row.reportedBack as boolean,
        ...storedError(row.errorCode, row.errorStatus)
    }
}

/** What the list asks of a run's row. */
function matching(orgId: string, query: RunListQuery): SQL | undefined {
    const { since } = query
    const { after, until } = pageStart(query)
    const at = after?.createdAt.toISOString()

    return and(
        ofOrg(run.orgId, orgId),
        ...(query.projectId === undefined
            ? // Written out, so that the partial index of the waiting runs serves it.
              [sql`run.status = 'awaiting_approval' AND run.expires_at IS NOT NULL`]
            : [
                  // Off its index where a release is asked for, whose own index holds far fewer: with no
                  // statistics SQLite rates the two alike, and takes whichever was made later.
                  query.releaseId === undefined
                      ? eq(run.projectId, sameId(query.projectId))
                      : sql`+${run.projectId} = ${sameId(query.projectId)}`,
                  query.statuses && inArray(run.status, [...query.statuses]),
                  query.actionId === undefined ? undefined : eq(run.actionId, query.actionId),
                  query.environmentId === undefined ? undefined : eq(run.environmentId, query.environmentId),
                  query.releaseId === undefined ? undefined : eq(run.releaseId, sameId(query.releaseId)),
                  query.sources && inArray(run.source, [...query.sources]),
                  query.actorId === undefined ? undefined : eq(run.actorId, query.actorId)
              ]),
        since && sql`run.created_at >= ${since.toISOString()}`,
        until && sql`run.created_at < ${until.toISOString()}`,
        ...(after
            ? [
                  // The first line is what lets the index start at the cursor.
                  sql`run.created_at <= ${at}`,
                  or(sql`run.created_at < ${at}`, sql`run.id < ${sameId(after.id)}`)
              ]
            : [])
    )
}

const referred = (ref: RunRef) =>
    'id' in ref
        ? eq(run.id, sameId(ref.id))
        : and(eq(run.projectId, sameId(ref.projectId)), eq(run.number, ref.number))

const toRunEvent = ({ orgId: _org, ...row }: typeof runEvent.$inferSelect): RunEventRow => ({
    ...row,
    type: row.type as RunEventRow['type'],
    fromStatus: row.fromStatus as RunEventRow['fromStatus'],
    toStatus: row.toStatus as RunEventRow['toStatus'],
    payload: JSON.parse(row.payload) as Record<string, unknown>,
    createdAt: new Date(row.createdAt)
})

export function createSqliteRunReadStore({ db }: SqliteDriver): RunReadStore {
    return {
        async listRuns({ orgId }, query) {
            // As on Postgres, where ids are uuids: anything else is no cursor.
            if ((query.after && !isUuid(query.after.id)) || namesNothing(query)) return []
            const rows = await db
                .select(listed)
                .from(run)
                .innerJoin(project, inItsProject)
                .leftJoin(release, itsRelease)
                .where(matching(orgId, query))
                .orderBy(desc(run.createdAt), desc(run.id))
                .limit(query.limit)

            return rows.map(toListed)
        },

        async listFailedRunsBy({ orgId }, actorId, { since, createdSince, limit }) {
            if (actorId.includes('\u0000')) return []
            const rows = await db
                .select(listed)
                .from(project)
                // In this order: the recent runs of each project off `run_project_recent`, never the history.
                .crossJoin(run)
                .leftJoin(release, itsRelease)
                .where(
                    and(
                        eq(project.orgId, orgId),
                        isNull(project.archivedAt),
                        inItsProject,
                        sql`run.created_at >= ${createdSince.toISOString()}`,
                        ofOrg(run.orgId, orgId),
                        eq(run.actorId, actorId),
                        sql`run.status IN ('failed', 'timed_out', 'dispatch_failed')`,
                        // The write that recorded the failure: a provider's own time may be long before it.
                        sql`run.updated_at >= ${since.toISOString()}`
                    )
                )
                .orderBy(asc(run.updatedAt), asc(run.id))
                .limit(limit)

            return rows.map(toListed)
        },

        async listWaitingRuns({ orgId }, limit) {
            const rows = await db
                .select(listed)
                .from(run)
                // In this order: the few runs that wait first, not every run of each project.
                .crossJoin(project)
                .leftJoin(release, itsRelease)
                .where(
                    and(
                        inItsProject,
                        ofOrg(run.orgId, orgId),
                        isNull(project.archivedAt),
                        // Written out, so that the partial index of the waiting runs serves it.
                        sql`run.status = 'awaiting_approval' AND run.expires_at IS NOT NULL`
                    )
                )
                .orderBy(asc(run.createdAt), asc(run.id))
                .limit(limit)

            return rows.map(toListed)
        },

        async listActiveRuns({ orgId }, limit, { actorId, oldestFirst = false } = {}) {
            if (actorId?.includes('\u0000')) return []
            const by = oldestFirst ? asc : desc
            const rows = await db
                .select(listed)
                .from(run)
                // In this order: the few runs that go on first, not every run of each project.
                .crossJoin(project)
                .leftJoin(release, itsRelease)
                .where(
                    and(
                        inItsProject,
                        ofOrg(run.orgId, orgId),
                        isNull(project.archivedAt),
                        // Written out, so that the partial index `run_reconcile` serves it.
                        sql`run.status IN ('queued', 'running')`,
                        actorId === undefined ? undefined : eq(run.actorId, actorId)
                    )
                )
                .orderBy(by(run.createdAt), by(run.id))
                .limit(limit)

            return rows.map(toListed)
        },

        async listPlaceRuns({ orgId }, places) {
            const found = new Map<string, PlaceRuns>()
            const wanted = new Map(
                places.map((place) => [`${place.projectId} ${place.environmentId}`, place])
            )
            const saidOf = (projectId: string, environmentId: string) => {
                const key = `${projectId} ${environmentId}`
                const place = wanted.get(key)
                if (!place) return undefined
                const said = found.get(key) ?? { ...place, lastSucceeded: null, newest: null }
                found.set(key, said)
                return said
            }

            const projects = [...new Set(places.map(({ projectId }) => projectId))]
            const newest = new Set<string>()
            const succeeded = new Set<string>()

            // Both of every place from one read of each project's runs, as no index leads with the environment:
            // a walk for each place would read them all again for one that never had a run. Each is the
            // greatest of its time, what breaks a tie, and the id.
            for (let from = 0; from < projects.length; from += MAX_BOUND_IDS) {
                const rows = await db
                    .select({
                        newest: sql<string>`max(run.created_at || run.id)`,
                        succeeded: sql<string | null>`max(CASE
                            WHEN run.status = 'succeeded' AND run.finished_at IS NOT NULL
                            THEN run.finished_at || printf('%012d', run.number) || run.id END)`
                    })
                    .from(run)
                    .where(
                        and(
                            ofOrg(run.orgId, orgId),
                            inArray(run.projectId, projects.slice(from, from + MAX_BOUND_IDS)),
                            isNotNull(run.environmentId)
                        )
                    )
                    .groupBy(run.projectId, run.environmentId)

                for (const row of rows) {
                    newest.add(row.newest.slice(TIME_CHARS))
                    if (row.succeeded) succeeded.add(row.succeeded.slice(TIME_CHARS + NUMBER_DIGITS))
                }
            }

            const picked = [...new Set([...newest, ...succeeded])]

            for (let from = 0; from < picked.length; from += MAX_BOUND_IDS) {
                const rows = await db
                    .select({
                        projectId: run.projectId,
                        environmentId: run.environmentId,
                        id: run.id,
                        number: run.number,
                        status: run.status,
                        createdAt: run.createdAt,
                        finishedAt: run.finishedAt,
                        releaseId: run.releaseId,
                        releaseRevision: run.releaseRevision,
                        tag: release.tag,
                        version: release.version
                    })
                    .from(run)
                    .leftJoin(release, itsRelease)
                    .where(inArray(run.id, picked.slice(from, from + MAX_BOUND_IDS)))

                for (const row of rows) {
                    const said = row.environmentId && saidOf(row.projectId, row.environmentId)
                    if (!said) continue
                    const { id, number, createdAt } = row

                    if (newest.has(id)) {
                        const status = row.status as RunStatus
                        said.newest = { id, number, status, createdAt: new Date(createdAt) }
                    }
                    if (succeeded.has(id)) {
                        said.lastSucceeded = {
                            run: {
                                id,
                                number,
                                finishedAt: new Date(row.finishedAt as string),
                                releaseRevision: row.releaseRevision
                            },
                            release: {
                                id: row.releaseId,
                                tag: row.tag,
                                version: json<{ raw: string }>(row.version)?.raw ?? null
                            }
                        }
                    }
                }
            }

            return [...found.values()]
        },

        async listRequesters({ orgId }, projectId, bounds) {
            const rows = await db
                .select({ actorId: run.actorId })
                .from(run)
                .where(and(ofOrg(run.orgId, orgId), eq(run.projectId, sameId(projectId))))
                .orderBy(desc(run.createdAt), desc(run.id))
                .limit(bounds.look + 1)

            return requestersIn(rows, bounds)
        },

        async findLastSucceeded({ orgId }, projectId, environmentIds) {
            if (!environmentIds.length) return []
            // One pass over the project's runs, whatever the number of environments.
            const newest = db
                .select({
                    environmentId: run.environmentId,
                    id: run.id,
                    number: run.number,
                    finishedAt: run.finishedAt,
                    releaseId: run.releaseId,
                    releaseRevision: run.releaseRevision,
                    projectId: run.projectId,
                    orgId: run.orgId,
                    place: sql<number>`row_number() OVER (PARTITION BY ${run.environmentId}
                        ORDER BY ${run.finishedAt} DESC, ${run.number} DESC)`.as('place')
                })
                .from(run)
                .where(
                    and(
                        ofOrg(run.orgId, orgId),
                        eq(run.projectId, sameId(projectId)),
                        eq(run.status, 'succeeded'),
                        isNotNull(run.finishedAt),
                        inArray(run.environmentId, [...environmentIds])
                    )
                )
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
                .from(newest)
                .leftJoin(
                    release,
                    and(
                        eq(release.id, newest.releaseId),
                        eq(release.projectId, newest.projectId),
                        eq(release.orgId, newest.orgId)
                    )
                )
                .where(eq(newest.place, 1))

            return rows.map((row) => ({
                environmentId: row.environmentId as string,
                run: {
                    id: row.id,
                    number: row.number,
                    finishedAt: new Date(row.finishedAt as string),
                    releaseRevision: row.releaseRevision
                },
                release: {
                    id: row.releaseId,
                    tag: row.tag,
                    version: json<{ raw: string }>(row.version)?.raw ?? null
                }
            }))
        },

        async listReportableRuns({ orgId }, releaseId, limit) {
            if (!isUuid(releaseId)) return []
            const rows = await db
                .select({ id: run.id, createdAt: run.createdAt })
                .from(run)
                .where(
                    and(
                        eq(run.orgId, orgId),
                        eq(run.releaseId, sameId(releaseId)),
                        or(isNotNull(run.callbackTokenHash), eq(run.status, 'running'))
                    )
                )
                .orderBy(desc(run.createdAt), desc(run.id))
                .limit(limit)

            return rows.map(({ id, createdAt }) => ({ id, createdAt: new Date(createdAt) }))
        },

        async listNewestRuns({ orgId }, projectId, releaseIds, look) {
            const asked = releaseIds.filter(isUuid).map(sameId)
            if (!asked.length) return []
            // The join reads each release's newest runs off `run_release`, and stops there.
            const newest = sql`${run.id} IN (SELECT newest.id FROM run AS newest
                WHERE newest.release_id = ${release.id} AND +newest.org_id = ${release.orgId}
                AND +newest.project_id = ${release.projectId}
                ORDER BY newest.created_at DESC, newest.id DESC LIMIT ${look + 1})`
            const looked = db
                .select({
                    releaseId: run.releaseId,
                    id: run.id,
                    number: run.number,
                    status: run.status,
                    environmentId: run.environmentId,
                    releaseRevision: run.releaseRevision,
                    configRevisionId: run.configRevisionId,
                    otherBuild:
                        sql<number>`CASE WHEN ${run.releaseRevision} = ${release.revision} THEN 0 ELSE 1 END`.as(
                            'other_build'
                        ),
                    age: sql<number>`row_number() OVER (PARTITION BY ${run.releaseId}
                        ORDER BY ${run.createdAt} DESC, ${run.id} DESC)`.as('age'),
                    read: sql<number>`count(*) OVER (PARTITION BY ${run.releaseId})`.as('read')
                })
                .from(release)
                .innerJoin(run, newest)
                .where(
                    and(
                        // A list in one parameter: D1 takes 100, and a page holds up to 200 releases.
                        sql`${release.id} IN (SELECT value FROM json_each(${JSON.stringify(asked)}))`,
                        ofOrg(release.orgId, orgId),
                        sql`+${release.projectId} = ${sameId(projectId)}`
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
            const asked = releaseIds.filter(isUuid).map(sameId)
            if (!asked.length) return []
            const rows = await db.all<DeploymentRunRow>(
                sqliteDeploymentRuns({
                    orgId,
                    projectId: sameId(projectId),
                    releaseIds: asked,
                    exceptRunId: exceptRunId === undefined ? undefined : sameId(exceptRunId)
                })
            )

            return rows.map(deploymentRun)
        },

        async viewRun({ orgId }, ref) {
            if (!('id' in ref) && !isRunNumber(ref.number)) return undefined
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
                    inputs: json(row.inputs),
                    reason: row.reason,
                    timeoutAt: date(row.timeoutAt),
                    result: json<RunResult>(row.result),
                    executorState: json<Record<string, unknown>>(row.executorState)
                }
            )
        },

        async listRunDecisions({ orgId }, runId) {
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
                        ofOrg(approval.orgId, orgId),
                        eq(approval.subjectType, 'run'),
                        eq(approval.subjectId, sameId(runId))
                    )
                )
                .orderBy(asc(approval.createdAt), asc(approval.id))

            return rows.map((row) => ({
                ...(row as Omit<RunDecisionRow, 'createdAt'>),
                createdAt: new Date(row.createdAt)
            }))
        },

        async readRunEvents({ orgId }, runId, page) {
            const after = 'after' in page ? page.after : undefined
            if (after !== undefined && !isEventCursor(after)) return []
            const rows = await db
                .select()
                .from(runEvent)
                .where(
                    and(
                        eq(runEvent.orgId, orgId),
                        eq(runEvent.runId, sameId(runId)),
                        after === undefined ? undefined : gt(runEvent.id, after)
                    )
                )
                .orderBy('last' in page ? desc(runEvent.id) : asc(runEvent.id))
                .limit('last' in page ? page.last : page.limit)
            if ('last' in page) rows.reverse()

            return rows.map(toRunEvent)
        },

        async readStatusChange({ orgId }, runId, status) {
            const [row] = await db
                .select()
                .from(runEvent)
                .where(
                    and(
                        eq(runEvent.orgId, orgId),
                        eq(runEvent.runId, sameId(runId)),
                        eq(runEvent.type, 'status_changed'),
                        eq(runEvent.toStatus, status)
                    )
                )
                .orderBy(desc(runEvent.id))
                .limit(1)

            return row && toRunEvent(row)
        },

        async listUserNames(ids) {
            const wanted = [...new Set(ids.filter(isUuid).map(sameId))]
            const names: { id: string; name: string }[] = []
            for (let start = 0; start < wanted.length; start += MAX_BOUND_IDS) {
                names.push(
                    ...(await db
                        .select({ id: authUser.id, name: authUser.name })
                        .from(authUser)
                        .where(inArray(authUser.id, wanted.slice(start, start + MAX_BOUND_IDS))))
                )
            }

            return names
        },

        async listUserIdentities(ids) {
            const wanted = [...new Set(ids.filter(isUuid).map(sameId))]
            const email = sql<
                string | null
            >`CASE WHEN ${authUser.emailVerified} = 1 THEN ${authUser.email} END`
            const identities: { id: string; name: string; email: string | null }[] = []
            for (let start = 0; start < wanted.length; start += MAX_BOUND_IDS) {
                identities.push(
                    ...(await db
                        .select({ id: authUser.id, name: authUser.name, email })
                        .from(authUser)
                        .where(inArray(authUser.id, wanted.slice(start, start + MAX_BOUND_IDS))))
                )
            }

            return identities
        }
    }
}
