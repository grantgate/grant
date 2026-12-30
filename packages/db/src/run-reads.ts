// SPDX-License-Identifier: Apache-2.0
// Reading runs for the dashboard and the API (.plan/09 §13.4). Every read is scoped to an organization, and
// gives the columns named here and no others: a run's row also holds its callback token's hash, its lock keys
// and its idempotency key.

import { type RunStatus, TERMINAL_RUN_STATUSES } from '@grantgate/config-model'
import type {
    DeploymentRun,
    ExternalRunRef,
    LastSucceededRun,
    OrgScope,
    RunHistoryRepository,
    RunResult
} from '@grantgate/core'
import { type AnyColumn, type SQL, sql } from 'drizzle-orm'
import type { RunEventRow, RunSource } from './store.ts'

/**
 * Which runs to list, newest first by creation then id. An index bounds what is read: a project's runs, from
 * the cursor or `until` down to `since`; one release's, where `releaseId` is given; or, with no project, the
 * runs that wait. `statuses`, `actionId`, `environmentId`, `sources` and `actorId` are tested on each of
 * those, so a value that few runs have walks all of them.
 */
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
          /** Any of these; all when absent. */
          sources?: readonly RunSource[]
          /** Who asked, as the row holds it: `user:<id>`, or another actor. */
          actorId?: string
          /** Created at this time or later. */
          since?: Date
          /** Created before this time. */
          until?: Date
      }
    /** The runs of every project that wait for approval. */
    | {
          projectId?: undefined
          statuses: readonly ['awaiting_approval']
          actionId?: undefined
          environmentId?: undefined
          releaseId?: undefined
          sources?: undefined
          actorId?: undefined
          since?: undefined
          until?: undefined
      }
)

/**
 * Where the scan of a page starts from above: after the last run of the page before, or before `until` where
 * that is lower. Only one of the two is asked: SQLite starts its index at the one it meets first and tests
 * the other row by row, through every page already given.
 */
export const pageStart = ({ after, until }: RunListQuery) =>
    after && (!until || after.createdAt < until) ? { after } : { until }

/** How far back to look for who asked, and how many of them to give. */
export interface RequesterBounds {
    look: number
    limit: number
}

export interface Requesters {
    /** `user:<id>`, or another actor: the one who asked last first. */
    actorIds: string[]
    /** Some may be left out: there are more than asked for, or the project has runs older than looked at. */
    more: boolean
}

/** The requesters of the runs read, newest first: up to `look` + 1 of them, the last to tell of older ones. */
export function requestersIn(
    rows: readonly { actorId: string }[],
    { look, limit }: RequesterBounds
): Requesters {
    const actorIds = [...new Set(rows.slice(0, look).map(({ actorId }) => actorId))]

    return { actorIds: actorIds.slice(0, limit), more: actorIds.length > limit || rows.length > look }
}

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
    /** Whether it keeps the hash of its token, never the hash: with no start time, says it may have left. */
    keepsToken: boolean
    /** `result.error.code`, and the HTTP status a provider's answer left beside it. Nothing else of it. */
    errorCode: string | null
    errorStatus: number | null
    /** Whether a report about it came back, with its token or by the older release route. */
    reportedBack: boolean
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

/** Which of a person's failed runs are read. */
export interface FailedBounds {
    /** Recorded as failed at this time or later, whenever the provider says it happened. */
    since: Date
    /** Asked for at this time or later: what bounds the read where no index is by the finish. */
    createdSince: Date
    limit: number
}

/** Which unfinished runs are read, and from which end. */
export interface ActiveRuns {
    /** Only those this actor asked for. */
    actorId?: string
    /** The longest asked for first. */
    oldestFirst?: boolean
}

/** A project's environment. */
export interface Place {
    projectId: string
    environmentId: string
}

/** What a place's runs have come to. */
export interface PlaceRuns extends Place {
    /** As `findLastSucceeded` says it: by when it finished. */
    lastSucceeded: Omit<LastSucceededRun, 'environmentId'> | null
    /** The run asked for there last, whatever came of it. */
    newest: { id: string; number: number; status: RunStatus; createdAt: Date } | null
}

export interface RunReadStore extends RunHistoryRepository {
    listRuns(scope: OrgScope, query: RunListQuery): Promise<ListedRun[]>
    /**
     * The runs `actorId` asked for, in projects not archived, that failed, timed out or could not be sent,
     * the longest recorded first. It reads those of the person, not the history of the organization.
     */
    listFailedRunsBy(scope: OrgScope, actorId: string, bounds: FailedBounds): Promise<ListedRun[]>
    /**
     * The queued and running runs of the organization's projects that are not archived, newest first, at
     * most `limit`. It reads the unfinished runs off their own index, never the history.
     */
    listActiveRuns(scope: OrgScope, limit: number, which?: ActiveRuns): Promise<ListedRun[]>
    /**
     * The runs that wait for approval in projects not archived, the longest waiting first, at most `limit`.
     * It reads the waiting runs off their own index, never the history.
     */
    listWaitingRuns(scope: OrgScope, limit: number): Promise<ListedRun[]>
    /**
     * Of each place that has had a run, in no order. On Postgres it reads two runs of a place off its
     * indexes; SQLite has none that leads with the environment, and reads each named project's runs once.
     */
    listPlaceRuns(scope: OrgScope, places: readonly Place[]): Promise<PlaceRuns[]>
    /**
     * Who asked for the project's newest `look` runs, each once. It reads those runs off their index, however
     * many the project has.
     */
    listRequesters(scope: OrgScope, projectId: string, bounds: RequesterBounds): Promise<Requesters>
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
    /**
     * The runs that say which environments these releases of a project have reached, as `DeploymentRun`
     * says, in no order. In one statement that reads every run of each release, off the releases' index.
     * `exceptRunId` leaves out a run that is being judged.
     */
    listDeploymentRuns(
        scope: OrgScope,
        projectId: string,
        releaseIds: readonly string[],
        exceptRunId?: string
    ): Promise<DeploymentRun[]>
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
export const namesNothing = ({ actionId, environmentId, releaseId, actorId }: RunListQuery) =>
    [actionId, environmentId, releaseId, actorId].some((value) => value?.includes('\u0000'))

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

/** Whether the run of the row keeps its token's hash. The same on every dialect. */
export const keepsToken = sql`(run.callback_token_hash IS NOT NULL)`.mapWith(Boolean)

/** Whether a report about the run of the row is among its events. The same on every dialect. */
export const reportedBack = sql`EXISTS (SELECT 1 FROM run_event e
    WHERE e.run_id = run.id AND e.type IN ('callback_event', 'late_update'))`.mapWith(Boolean)

/** The two facts read of a run's stored error, where they are what they should be. */
export const storedError = (code: unknown, status: unknown) => ({
    errorCode: typeof code === 'string' ? code : null,
    // SQLite's driver for Node gives an integer read out of JSON as a BigInt.
    errorStatus: typeof status === 'number' || typeof status === 'bigint' ? Number(status) : null
})

/** Standard approvals given to the run of the row. The same on every dialect. */
export const approvalsGiven = sql`(SELECT count(*) FROM approval a
    WHERE a.subject_type = 'run' AND a.subject_id = run.id AND a.kind = 'standard'
    AND a.decision = 'approved' AND a.org_id = run.org_id)`.mapWith(Number)
