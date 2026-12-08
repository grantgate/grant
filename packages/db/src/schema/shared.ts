// SPDX-License-Identifier: Apache-2.0
// SQL fragments shared by the Postgres and SQLite schemas, so both dialects enforce the same rules.

import {
    LOCK_HOLDING_STATUSES,
    RELEASE_EVENT_TYPES,
    RELEASE_SOURCE_KINDS,
    RELEASE_STATUSES,
    RUN_EVENT_TYPES,
    RUN_STATUSES
} from '@grantgate/config-model'
import { sql } from 'drizzle-orm'

// Values are compile-time constants from config-model, never user input, so inlining them is safe.
const list = (values: readonly string[]) => sql.raw(values.map((value) => `'${value}'`).join(', '))

export const runStatusCheck = sql`status IN (${list(RUN_STATUSES)})`
export const runSourceCheck = sql`source IN (${list(['web', 'chat', 'api', 'agent'])})`
export const runEventTypeCheck = sql`type IN (${list(RUN_EVENT_TYPES)})`
export const jobStatusCheck = sql`status IN (${list(['pending', 'running', 'succeeded', 'dead'])})`

/** Partial index predicate behind the one-active-run-per-lock rule (D-10.4, .plan/10 §9.1). */
export const lockHoldingPredicate = sql`lock_key IS NOT NULL AND status IN (${list(LOCK_HOLDING_STATUSES)})`

/** Active runs that hold their environment, shared or exclusive. */
export const envHoldingPredicate = sql`env_key IS NOT NULL AND status IN (${list(LOCK_HOLDING_STATUSES)})`

/** Statuses that hold locks, as a SQL list for queries. */
export const lockHoldingList = list(LOCK_HOLDING_STATUSES)

/** Runs the reconciler looks at (.plan/09 §9). */
export const reconcilePredicate = sql`status IN ('queued', 'running')`

/** Partial index predicate behind job dedupe (.plan/10 §11.1). */
export const jobOpenPredicate = sql`dedupe_key IS NOT NULL AND status IN ('pending', 'running')`

export const REVISION_STATUSES = [
    'draft',
    'pending_approval',
    'published',
    'superseded',
    'discarded'
] as const
export type RevisionStatus = (typeof REVISION_STATUSES)[number]

export const revisionStatusCheck = sql`status IN (${list(REVISION_STATUSES)})`

/** One draft or pending revision per project (D-03.1). */
export const openRevisionPredicate = sql`status IN ('draft', 'pending_approval')`

export const channelModeCheck = sql`mode IN ('app', 'webhook')`

export const releaseStatusCheck = sql`status IN (${list(RELEASE_STATUSES)})`
export const releaseSourceCheck = sql`source IN (${list(RELEASE_SOURCE_KINDS)})`
export const releaseEventTypeCheck = sql`type IN (${list(RELEASE_EVENT_TYPES)})`

/** Runs of a release that have not started; a re-announce expires them (.plan/10 §14). */
export const UNSTARTED_RUN_STATUSES = ['created', 'awaiting_approval', 'blocked'] as const
export const unstartedRunList = list(UNSTARTED_RUN_STATUSES)
