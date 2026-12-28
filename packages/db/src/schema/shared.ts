// SPDX-License-Identifier: Apache-2.0
// SQL fragments shared by the Postgres and SQLite schemas, so both dialects enforce the same rules.

import {
    CARD_UPDATE_MODES,
    CHANNEL_MODES,
    CONNECTION_STATUSES,
    LOCK_HOLDING_STATUSES,
    PROJECT_ROLES,
    RELEASE_EVENT_TYPES,
    RELEASE_SOURCE_KINDS,
    RELEASE_STATUSES,
    RUN_EVENT_TYPES,
    RUN_SOURCES,
    RUN_STATUSES,
    UNSTARTED_RUN_STATUSES
} from '@grantgate/config-model'
import { sql } from 'drizzle-orm'

// Values are compile-time constants from config-model, never user input, so inlining them is safe.
const list = (values: readonly string[]) => sql.raw(values.map((value) => `'${value}'`).join(', '))

export const runStatusCheck = sql`status IN (${list(RUN_STATUSES)})`
export const runSourceCheck = sql`source IN (${list(RUN_SOURCES)})`
export const runEventTypeCheck = sql`type IN (${list(RUN_EVENT_TYPES)})`
export const jobStatusCheck = sql`status IN (${list(['pending', 'running', 'succeeded', 'dead'])})`

// Approval decision facts (.plan/10 §9.3), not a permission check.
export const approvalSubjectCheck = sql`subject_type = 'run'`
export const approvalKindCheck = sql`kind IN ('standard', 'break_glass')`
export const approvalDecisionCheck = sql`decision IN ('approved', 'rejected')`
export const approvalSourceCheck = sql`source IN ('web', 'chat', 'api')`

/** Partial index predicate behind the one-active-run-per-lock rule (D-10.4, .plan/10 §9.1). */
export const lockHoldingPredicate = sql`lock_key IS NOT NULL AND status IN (${list(LOCK_HOLDING_STATUSES)})`

/** Active runs that hold their environment, shared or exclusive. */
export const envHoldingPredicate = sql`env_key IS NOT NULL AND status IN (${list(LOCK_HOLDING_STATUSES)})`

/** Statuses that hold locks, as a SQL list for queries. */
export const lockHoldingList = list(LOCK_HOLDING_STATUSES)

/** Runs the reconciler looks at (.plan/09 §9). */
export const reconcilePredicate = sql`status IN ('queued', 'running')`

/** Runs whose card has not been queued for what they are now: the card scan reads these alone. */
export const runCardDuePredicate = sql`card_version < version`

/** Partial index predicate behind job dedupe (.plan/10 §11.1). */
export const jobOpenPredicate = sql`dedupe_key IS NOT NULL AND status IN ('pending', 'running')`

/** Open jobs with no attempt left: the sweep that ends them reads these alone (Postgres). */
export const jobSpentPredicate = sql`attempts >= max_attempts AND status IN ('pending', 'running')`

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

/** Runs of a release that have not started; a change or failure of the release expires them (10 §14). */
export const unstartedRunList = list(UNSTARTED_RUN_STATUSES)

/**
 * Release `a` is older than release `b` of the same type (03 D-03.18): by version_sort within one version
 * scheme, then by when it was announced; across schemes (the type changed its scheme) by when it was
 * announced alone, since `s:` and `c:` keys do not compare. `a` and `b` are table aliases, never input.
 */
export const releaseOlderText = (a: string, b: string) =>
    `(CASE WHEN substr(${a}.version_sort, 1, 2) = substr(${b}.version_sort, 1, 2)
        THEN (${a}.version_sort, ${a}.created_at, ${a}.id) < (${b}.version_sort, ${b}.created_at, ${b}.id)
        ELSE (${a}.created_at, ${a}.id) < (${b}.created_at, ${b}.id) END)`

export const releaseOlder = (a: string, b: string) => sql.raw(releaseOlderText(a, b))

/**
 * The next ready release of `a`'s type after `a` (`releaseOlder`), as a scalar subquery, or NULL: of the
 * same version scheme the lowest version, else the first announced, so the order agrees with
 * releaseOlder across schemes. With `readyAfter`, only one that became ready after `a` did. `a` is a table
 * alias, never input.
 */
export const newerReadyText = (a: string, readyAfter = false) => {
    const next = (scheme: string, order: string) => `(
        SELECT n.id FROM release AS n
        WHERE n.project_id = ${a}.project_id AND n.release_type_id = ${a}.release_type_id
          AND n.status = 'ready' AND n.id <> ${a}.id AND ${releaseOlderText(a, 'n')}
          AND substr(n.version_sort, 1, 2) ${scheme} substr(${a}.version_sort, 1, 2)
          ${readyAfter ? `AND n.ready_at > ${a}.ready_at` : ''}
        ORDER BY ${order} LIMIT 1)`

    // Two subqueries: D1's SQLite cannot use an outer column in a subquery's ORDER BY.
    return `COALESCE(${next('=', 'n.version_sort, n.created_at, n.id')}, ${next('<>', 'n.created_at, n.id')})`
}

/** No run of release `a` succeeded: it was never deployed. `a` is a table alias, never input. */
export const undeployedText = (a: string) =>
    `NOT EXISTS (SELECT 1 FROM run WHERE run.release_id = ${a}.id AND run.status = 'succeeded')`

/** `api_token` rules both dialects enforce (.plan/10 §6.5): a person's token names the person, a CI one its project. */
export const apiTokenKindCheck = sql`kind IN ('pat', 'ci')`
export const apiTokenSourceCheck = sql`source IN ('manual', 'oidc_exchange')`
export const apiTokenOwnerCheck = sql`(kind = 'pat') = (user_id IS NOT NULL) AND (kind <> 'ci' OR project_id IS NOT NULL)`

/** Who did what an audit event records. An id, never a name or an email address, is kept in `actor_id`. */
export const AUDIT_ACTOR_TYPES = ['user', 'token', 'run_token', 'system', 'connection', 'agent'] as const
export type AuditActorType = (typeof AUDIT_ACTOR_TYPES)[number]
export const auditActorTypeCheck = sql`actor_type IN (${list(AUDIT_ACTOR_TYPES)})`

/**
 * A row is sealed as a whole or not at all: its sequence number, the hash chain and the seal time arrive
 * together. `action` is checked by the writer alone, since the catalogue of actions keeps growing.
 */
export const auditEventSealCheck = sql`(seq IS NULL AND prev_hash IS NULL AND hash IS NULL AND sealed_at IS NULL)
    OR (seq IS NOT NULL AND prev_hash IS NOT NULL AND hash IS NOT NULL AND sealed_at IS NOT NULL)`

/** Events whose hash the sealer has not written yet: the seal sweep reads these alone. */
export const auditEventUnsealedPredicate = sql`hash IS NULL`

/** `connection` and `secret` rules both dialects enforce (.plan/10 §6.1, §6.2). */
export const connectionStatusCheck = sql`status IN (${list(CONNECTION_STATUSES)})`
export const projectRoleCheck = sql`role IN (${list(PROJECT_ROLES)})`
export const cardUpdateModeCheck = sql`update_mode IN (${list(CARD_UPDATE_MODES)})`
export const cardChannelModeCheck = sql`channel_mode IS NULL OR channel_mode IN (${list(CHANNEL_MODES)})`
export const secretVersionCheck = sql`version >= 1`
