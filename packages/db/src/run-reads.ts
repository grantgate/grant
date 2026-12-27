// SPDX-License-Identifier: Apache-2.0
// Reading runs for the dashboard and the API (.plan/09 §13.4). Every read is scoped to an organization, and
// gives the columns named here and no others: a run's row also holds its callback token's hash, its lock keys
// and its idempotency key.

import { type RunStatus, TERMINAL_RUN_STATUSES } from '@grantgate/config-model'
import type { ExternalRunRef, OrgScope, RunHistoryRepository, RunResult } from '@grantgate/core'
import { type AnyColumn, type SQL, sql } from 'drizzle-orm'
import type { RunEventRow, RunSource } from './store.ts'

/** Which runs to list, newest first by creation then id. Only what an index serves can be asked. */
export type RunListQuery = {
    limit: number
    /** The last run of the page before. */
    after?: { createdAt: Date; id: string }
} & (
    | {
          projectId: string
          /** Any of these; all when absent. */
          statuses?: readonly RunStatus[]
          actionId?: string
          environmentId?: string
          releaseId?: string
      }
    /** The runs of every project that wait for approval. */
    | {
          projectId?: undefined
          statuses: readonly ['awaiting_approval']
          actionId?: undefined
          environmentId?: undefined
          releaseId?: undefined
      }
)

/** A run of a project that is in the organization, as a list shows it. */
export interface ListedRun {
    id: string
    number: number
    status: RunStatus
    project: { id: string; slug: string; name: string }
    actionId: string
    environmentId: string | null
    /** `tag` and `version` are null when Grant does not have the release. */
    release: { id: string; tag: string | null; version: string | null }
    /** Of the release, when the run was admitted: the build it is of. Null for a run that kept none. */
    releaseRevision: number | null
    /** `user:<id>`, or another actor. */
    actorId: string
    source: RunSource
    /** The revision the run was admitted with, which names its action and environment. */
    configRevisionId: string | null
    approvalsRequired: number
    /** Standard approvals given. */
    approvalsGiven: number
    dispatchUncertain: boolean
    createdAt: Date
    startedAt: Date | null
    finishedAt: Date | null
    updatedAt: Date
    expiresAt: Date | null
    /** Where the run is at its provider; `data` is the connector's own. */
    externalRef: ExternalRunRef | null
}

/** One run with what its page is built from. Whoever answers with it picks what goes out. */
export interface ViewedRun extends ListedRun {
    /** Of the release now: another one once it was rebuilt, and then approving is refused. */
    currentReleaseRevision: number | null
    commitSha: string | null
    /** As stored, secret inputs included. Null when there is none, or it cannot be read. */
    inputs: unknown
    reason: string | null
    timeoutAt: Date | null
    result: RunResult | null
    /** What Grant keeps for the executor while the run goes on. */
    executorState: Record<string, unknown> | null
}

export type RunRef = { id: string } | { projectId: string; number: number }

export interface RunDecisionRow {
    approverId: string
    kind: 'standard' | 'break_glass'
    decision: 'approved' | 'rejected'
    comment: string | null
    source: RunSource
    createdAt: Date
}

/**
 * The latest `last` events of a run, or the first `limit` after the event `after`. On Postgres an event gets
 * its id as it is inserted, not as that commits, and two writers of a run can commit out of order: `after`
 * pages through a history, and whoever follows a live run reads the latest page again.
 */
export type RunEventPage = { last: number } | { after: number; limit: number }

/** A release's newest run in one environment, or the newest of its runs in none. */
export interface NewestRun {
    id: string
    number: number
    status: RunStatus
    environmentId: string | null
    releaseRevision: number | null
    /** The revision the run was admitted with, which names its environment. */
    configRevisionId: string | null
}

/** Where one release ran, as far as the newest of its runs say. */
export interface ReleaseNewestRuns {
    releaseId: string
    /**
     * One for each environment, and one for the runs in none, newest first: of the release's build where
     * there is such a run, since one of another build says nothing of what this one did there.
     */
    runs: NewestRun[]
    /** One of the runs looked at has not finished. */
    unfinished: boolean
    /** It has older runs than those looked at. */
    older: boolean
}

export interface ReportableRunRow {
    id: string
    createdAt: Date
}

export interface RunReadStore extends RunHistoryRepository {
    listRuns(scope: OrgScope, query: RunListQuery): Promise<ListedRun[]>
    /**
     * A release's runs that a report from outside can be about: those that were, or may have been, sent, which
     * keep a run token, and those running that nothing was sent for, as a checklist. Newest first, at most
     * `limit`.
     */
    listReportableRuns(scope: OrgScope, releaseId: string, limit: number): Promise<ReportableRunRow[]>
    /**
     * Where each of these releases of a project ran, in one query that reads at most `look` + 1 runs of each
     * off the release's index, however many it has. A release with no run is left out.
     */
    listNewestRuns(
        scope: OrgScope,
        projectId: string,
        releaseIds: readonly string[],
        look: number
    ): Promise<ReleaseNewestRuns[]>
    /** Undefined when the organization has no such run. */
    viewRun(scope: OrgScope, ref: RunRef): Promise<ViewedRun | undefined>
    /** Oldest first. */
    listRunDecisions(scope: OrgScope, runId: string): Promise<RunDecisionRow[]>
    /** Oldest first. */
    readRunEvents(scope: OrgScope, runId: string, page: RunEventPage): Promise<RunEventRow[]>
    /** The event that last brought the run to `status`, however many came after; undefined when none did. */
    readStatusChange(scope: OrgScope, runId: string, status: RunStatus): Promise<RunEventRow | undefined>
    /**
     * The names of these accounts, in no order; an id without one is left out. No organization scopes it, so
     * that whoever has left one is still named: pass only ids read from its own rows.
     */
    listUserNames(ids: readonly string[]): Promise<{ id: string; name: string }[]>
    /**
     * As `listUserNames`, with each account's address where it has proved it, and null where it has not: for a
     * card, which names by a verified address an account that has no name.
     */
    listUserIdentities(ids: readonly string[]): Promise<{ id: string; name: string; email: string | null }[]>
}

/** Postgres cannot compare text with U+0000, so no run is asked for by it, on any dialect. */
export const namesNothing = ({ actionId, environmentId, releaseId }: RunListQuery) =>
    [actionId, environmentId, releaseId].some((value) => value?.includes('\u0000'))

/** The number a run has within its project: what the column holds on every dialect. */
export const isRunNumber = (value: number) => Number.isInteger(value) && value > 0 && value <= 2_147_483_647

/** An event id to read on from: 0 reads from the start. */
export const isEventCursor = (value: number) => Number.isSafeInteger(value) && value >= 0

/** A row of the query behind `listNewestRuns`: one of the runs it gives, with what holds for its release. */
export interface NewestRunRow extends NewestRun {
    releaseId: string
    /** How many runs of the release were read. */
    read: number
    open: number
}

/** The rows, newest first, as the releases they are of. */
export function byRelease(rows: readonly NewestRunRow[], look: number): ReleaseNewestRuns[] {
    const releases = new Map<string, ReleaseNewestRuns>()

    for (const { releaseId, read, open, ...run } of rows) {
        const release = releases.get(releaseId) ?? {
            releaseId,
            runs: [],
            unfinished: open === 1,
            older: read > look
        }
        release.runs.push(run)
        releases.set(releaseId, release)
    }

    return [...releases.values()]
}

/** 1 where a run of the row's release has not finished. The same on every dialect. */
export const unfinishedOf = (status: AnyColumn | SQL.Aliased, releaseId: AnyColumn | SQL.Aliased) =>
    sql`max(CASE WHEN ${status} IN ${TERMINAL_RUN_STATUSES} THEN 0 ELSE 1 END) OVER (PARTITION BY ${releaseId})`.mapWith(
        Number
    )

/** Standard approvals given to the run of the row. The same on every dialect. */
export const approvalsGiven = sql`(SELECT count(*) FROM approval a
    WHERE a.subject_type = 'run' AND a.subject_id = run.id AND a.kind = 'standard'
    AND a.decision = 'approved' AND a.org_id = run.org_id)`.mapWith(Number)
