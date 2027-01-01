// SPDX-License-Identifier: Apache-2.0
// Postgres schema. Must stay logically identical to schema/sqlite.ts (.plan/10 §20, parity check). Indexes
// that only serve Postgres's plans have no SQLite counterpart.

import { sql } from 'drizzle-orm'
import {
    type AnyPgColumn,
    bigint,
    boolean,
    check,
    customType,
    foreignKey,
    index,
    integer,
    jsonb,
    pgTable,
    primaryKey,
    smallint,
    text,
    timestamp,
    uniqueIndex,
    uuid
} from 'drizzle-orm/pg-core'
import { authOrganization } from './pg-auth.ts'
import {
    apiTokenKindCheck,
    apiTokenOwnerCheck,
    apiTokenSourceCheck,
    approvalDecisionCheck,
    approvalKindCheck,
    approvalSourceCheck,
    approvalSubjectCheck,
    auditActorTypeCheck,
    auditEventSealCheck,
    auditEventUnsealedPredicate,
    cardChannelModeCheck,
    cardUpdateModeCheck,
    channelModeCheck,
    connectionStatusCheck,
    envHoldingPredicate,
    jobOpenPredicate,
    jobSpentPredicate,
    jobStatusCheck,
    lockHoldingPredicate,
    openRevisionPredicate,
    projectRoleCheck,
    reconcilePredicate,
    releaseEventTypeCheck,
    releaseSourceCheck,
    releaseStatusCheck,
    revisionStatusCheck,
    runCardDuePredicate,
    runEventTypeCheck,
    runSourceCheck,
    runStatusCheck,
    secretVersionCheck
} from './shared.ts'

const tz = { withTimezone: true, mode: 'date' } as const

/** text in the "C" collation: ordered by bytes, so sort keys order the same on every server. */
const byteText = customType<{ data: string }>({ dataType: () => 'text COLLATE "C"' })

export const run = pgTable(
    'run',
    {
        id: uuid('id').primaryKey(),
        orgId: uuid('org_id').notNull(),
        projectId: uuid('project_id').notNull(),
        number: integer('number').notNull(),
        actionId: text('action_id').notNull(),
        releaseId: uuid('release_id').notNull(),
        environmentId: text('environment_id'),
        status: text('status').notNull(),
        lockKey: text('lock_key'),
        envKey: text('env_key'),
        envExclusive: boolean('env_exclusive').notNull().default(false),
        // Set by the statement that last wrote the row, so the side effects in the same atomic group
        // can tell whether it was their own write that won (.plan/10 §12.2).
        opToken: text('op_token'),
        actorId: text('actor_id').notNull(),
        source: text('source').notNull(),
        idempotencyKey: text('idempotency_key'),
        requestHash: text('request_hash'),
        configRevisionId: uuid('config_revision_id'),
        releaseRevision: integer('release_revision'),
        inputs: jsonb('inputs'),
        reason: text('reason'),
        approvalsRequired: integer('approvals_required').notNull().default(0),
        expiresAt: timestamp('expires_at', tz),
        queuedAt: timestamp('queued_at', tz),
        dispatchAt: timestamp('dispatch_at', tz),
        // Dispatch and result (.plan/10 §9.1). The token hash is lowercase hex SHA-256, as on SQLite.
        externalRef: jsonb('external_ref'),
        executorState: jsonb('executor_state'),
        dispatchUncertain: boolean('dispatch_uncertain').notNull().default(false),
        callbackTokenHash: text('callback_token_hash'),
        callbackTokenExpiresAt: timestamp('callback_token_expires_at', tz),
        result: jsonb('result'),
        startedAt: timestamp('started_at', tz),
        finishedAt: timestamp('finished_at', tz),
        timeoutAt: timestamp('timeout_at', tz),
        nextReconcileAt: timestamp('next_reconcile_at', tz),
        createdAt: timestamp('created_at', tz).notNull(),
        updatedAt: timestamp('updated_at', tz).notNull(),
        version: integer('version').notNull().default(1),
        // The `version` a card job was last queued for.
        cardVersion: integer('card_version').notNull().default(0),
        // What the run's card shows of its release, as it was at admission: a rebuild overwrites the release's
        // row. Null for a run it was not kept for. Never a secret.
        releaseSnapshot: jsonb('release_snapshot')
    },
    (t) => [
        check('run_status_check', runStatusCheck),
        check('run_source_check', runSourceCheck),
        uniqueIndex('run_project_number').on(t.projectId, t.number),
        uniqueIndex('run_org_idempotency').on(t.orgId, t.idempotencyKey),
        uniqueIndex('run_one_active_per_lock').on(t.lockKey).where(lockHoldingPredicate),
        index('run_env_active').on(t.envKey).where(envHoldingPredicate),
        index('run_approval_deadline')
            .on(t.expiresAt, t.id)
            .where(sql`status = 'awaiting_approval' AND expires_at IS NOT NULL`),
        index('run_release_action_number').on(
            t.releaseId,
            t.actionId,
            t.environmentId,
            t.releaseRevision,
            t.number.desc()
        ),
        index('run_release').on(t.releaseId, t.createdAt.desc()),
        index('run_project_recent').on(t.projectId, t.createdAt.desc()),
        // Postgres alone has these two: what succeeded last in an environment, read from the end of its
        // index, and the runs that wait in an organization, newest first.
        index('run_succeeded')
            .on(t.projectId, t.environmentId, t.finishedAt, t.number)
            .where(sql`status = 'succeeded' AND finished_at IS NOT NULL`),
        // The run asked for last in an environment, for the front page. SQLite reads a project's runs.
        index('run_place_recent').on(t.projectId, t.environmentId, t.createdAt.desc(), t.id.desc()),
        // A person's runs that did not succeed, the last to finish first. SQLite reads recent runs.
        index('run_failed_by')
            .on(t.orgId, t.actorId, t.finishedAt.desc())
            .where(sql`status IN ('failed', 'timed_out', 'dispatch_failed')`),
        index('run_waiting')
            .on(t.orgId, t.createdAt.desc())
            .where(sql`status = 'awaiting_approval' AND expires_at IS NOT NULL`),
        index('run_reconcile').on(t.nextReconcileAt).where(reconcilePredicate),
        index('run_card_due').on(t.id).where(runCardDuePredicate)
    ]
)

// Run decisions only. The writer must prove run ownership and approver eligibility before recording a vote.
export const approval = pgTable(
    'approval',
    {
        id: uuid('id').primaryKey(),
        orgId: uuid('org_id')
            .notNull()
            .references(() => authOrganization.id, { onDelete: 'cascade' }),
        subjectType: text('subject_type').notNull(),
        subjectId: uuid('subject_id').notNull(),
        kind: text('kind').notNull().default('standard'),
        decision: text('decision').notNull(),
        // Keep the historical actor ID after an account is deleted (13 §17.2).
        approverId: uuid('approver_id').notNull(),
        comment: text('comment'),
        source: text('source').notNull(),
        stepUpAt: timestamp('step_up_at', tz),
        // Supply the decision time, not the transaction's start time.
        createdAt: timestamp('created_at', tz).notNull()
    },
    (t) => [
        check(
            'approval_created_at_check',
            sql`created_at >= TIMESTAMPTZ '0001-01-01 00:00:00+00' AND created_at < TIMESTAMPTZ '10000-01-01 00:00:00+00'`
        ),
        check(
            'approval_step_up_at_check',
            sql`step_up_at >= TIMESTAMPTZ '0001-01-01 00:00:00+00' AND step_up_at < TIMESTAMPTZ '10000-01-01 00:00:00+00'`
        ),
        check('approval_subject_type_check', approvalSubjectCheck),
        check('approval_kind_check', approvalKindCheck),
        check('approval_decision_check', approvalDecisionCheck),
        check('approval_source_check', approvalSourceCheck),
        uniqueIndex('approval_one_decision').on(t.subjectType, t.subjectId, t.kind, t.approverId),
        index('approval_org').on(t.orgId),
        index('approval_approver').on(t.approverId)
    ]
)

export const runEvent = pgTable(
    'run_event',
    {
        id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
        orgId: uuid('org_id').notNull(),
        runId: uuid('run_id')
            .notNull()
            .references(() => run.id, { onDelete: 'cascade' }),
        type: text('type').notNull(),
        fromStatus: text('from_status'),
        toStatus: text('to_status'),
        payload: jsonb('payload').notNull().default({}),
        actor: text('actor').notNull(),
        createdAt: timestamp('created_at', tz).notNull()
    },
    (t) => [check('run_event_type_check', runEventTypeCheck), index('run_event_run').on(t.runId, t.id)]
)

export const job = pgTable(
    'job',
    {
        id: uuid('id').primaryKey(),
        orgId: uuid('org_id'),
        type: text('type').notNull(),
        payload: jsonb('payload').notNull(),
        status: text('status').notNull().default('pending'),
        priority: smallint('priority').notNull().default(0),
        runAt: timestamp('run_at', tz).notNull(),
        attempts: integer('attempts').notNull().default(0),
        maxAttempts: integer('max_attempts').notNull().default(5),
        lockedBy: text('locked_by'),
        lockedUntil: timestamp('locked_until', tz),
        lastError: jsonb('last_error'),
        dedupeKey: text('dedupe_key'),
        createdAt: timestamp('created_at', tz).notNull(),
        updatedAt: timestamp('updated_at', tz).notNull(),
        finishedAt: timestamp('finished_at', tz)
    },
    (t) => [
        check('job_status_check', jobStatusCheck),
        uniqueIndex('job_dedupe_open').on(t.dedupeKey).where(jobOpenPredicate),
        // What SQLite's job_ready serves, by type: a claim reads each type's waiting jobs from the highest
        // priority down, and within one priority by when they are due. The two after it, for lapsed and
        // spent jobs, are Postgres's alone.
        index('job_due').on(t.type, t.priority.desc(), t.runAt).where(sql`status = 'pending'`),
        index('job_lapsing').on(t.lockedUntil).where(sql`status = 'running'`),
        index('job_spent').on(t.type).where(jobSpentPredicate)
    ]
)

export const project = pgTable(
    'project',
    {
        id: uuid('id').primaryKey(),
        orgId: uuid('org_id').notNull(),
        slug: text('slug').notNull(),
        name: text('name').notNull(),
        icon: text('icon'),
        color: text('color'),
        description: text('description'),
        // No foreign key: it would make project and config_revision depend on each other (.plan/10 §7.1).
        publishedRevisionId: uuid('published_revision_id'),
        revisionSeq: integer('revision_seq').notNull().default(0),
        archivedAt: timestamp('archived_at', tz),
        createdAt: timestamp('created_at', tz).notNull(),
        updatedAt: timestamp('updated_at', tz).notNull()
    },
    (t) => [uniqueIndex('project_org_slug').on(t.orgId, t.slug)]
)

export const configRevision = pgTable(
    'config_revision',
    {
        id: uuid('id').primaryKey(),
        orgId: uuid('org_id').notNull(),
        projectId: uuid('project_id')
            .notNull()
            .references(() => project.id, { onDelete: 'cascade' }),
        number: integer('number'),
        status: text('status').notNull(),
        schemaVersion: integer('schema_version').notNull(),
        document: jsonb('document').notNull(),
        documentHash: text('document_hash'),
        baseRevisionId: uuid('base_revision_id'),
        draftVersion: integer('draft_version').notNull().default(1),
        changeSummary: jsonb('change_summary'),
        requiresApproval: boolean('requires_approval').notNull().default(false),
        opToken: text('op_token'),
        authorId: text('author_id'),
        /** Everyone who opened, saved or submitted the revision: none of them may approve it (12 §17.3). */
        editors: jsonb('editors').$type<string[]>().notNull().default([]),
        /** Why the revision came back from approval, by whom and when, until it is submitted again (12 §17.2). */
        rejection: jsonb('rejection').$type<{ reason: string; by: string; at: string }>(),
        publishedBy: text('published_by'),
        publishedAt: timestamp('published_at', tz),
        createdAt: timestamp('created_at', tz).notNull(),
        updatedAt: timestamp('updated_at', tz).notNull()
    },
    (t) => [
        check('config_revision_status_check', revisionStatusCheck),
        uniqueIndex('config_revision_number').on(t.projectId, t.number),
        uniqueIndex('config_revision_one_open').on(t.projectId).where(openRevisionPredicate),
        index('config_revision_history').on(t.projectId, t.number.desc()).where(sql`number IS NOT NULL`)
    ]
)

const projectionColumns = {
    projectId: uuid('project_id')
        .notNull()
        .references(() => project.id, { onDelete: 'cascade' }),
    orgId: uuid('org_id').notNull(),
    revisionId: uuid('revision_id').notNull()
}

export const projectEnvironment = pgTable(
    'project_environment',
    {
        ...projectionColumns,
        environmentId: text('environment_id').notNull(),
        name: text('name').notNull(),
        orderIndex: integer('order_index').notNull(),
        color: text('color'),
        protected: boolean('protected').notNull()
    },
    (t) => [primaryKey({ columns: [t.projectId, t.environmentId] })]
)

export const projectReleaseType = pgTable(
    'project_release_type',
    {
        ...projectionColumns,
        releaseTypeId: text('release_type_id').notNull(),
        name: text('name').notNull(),
        sourceKinds: jsonb('source_kinds').notNull(),
        tagPattern: text('tag_pattern').notNull(),
        tagSyntax: text('tag_syntax').notNull(),
        versionScheme: text('version_scheme').notNull()
    },
    (t) => [primaryKey({ columns: [t.projectId, t.releaseTypeId] })]
)

export const projectAction = pgTable(
    'project_action',
    {
        ...projectionColumns,
        actionId: text('action_id').notNull(),
        label: text('label').notNull(),
        style: text('style').notNull(),
        orderIndex: integer('order_index').notNull(),
        executorKind: text('executor_kind').notNull(),
        connectionId: uuid('connection_id'),
        environmentIds: jsonb('environment_ids').notNull(),
        releaseTypeIds: jsonb('release_type_ids').notNull(),
        lockScope: text('lock_scope').notNull(),
        lockGroup: text('lock_group').notNull()
    },
    (t) => [
        primaryKey({ columns: [t.projectId, t.actionId] }),
        index('project_action_connection').on(t.connectionId)
    ]
)

export const projectChannel = pgTable(
    'project_channel',
    {
        ...projectionColumns,
        channelId: text('channel_id').notNull(),
        kind: text('kind').notNull(),
        connectionId: uuid('connection_id'),
        target: text('target').notNull(),
        mode: text('mode').notNull()
    },
    (t) => [
        primaryKey({ columns: [t.projectId, t.channelId] }),
        check('project_channel_mode_check', channelModeCheck),
        index('project_channel_connection').on(t.connectionId)
    ]
)

export const projectConnectionUsage = pgTable(
    'project_connection_usage',
    {
        ...projectionColumns,
        connectionId: uuid('connection_id').notNull(),
        path: text('path').notNull()
    },
    (t) => [
        primaryKey({ columns: [t.projectId, t.path] }),
        index('project_connection_usage_connection').on(t.connectionId),
        // A usage names a connection of its own organization. A publish that uses a connection deleted after
        // its check fails here, and so does a delete under a usage just committed (D-10.31); SQLite has a
        // trigger, its writes being one at a time.
        foreignKey({
            name: 'project_connection_usage_connection_fkey',
            columns: [t.orgId, t.connectionId],
            foreignColumns: [connection.orgId, connection.id]
        })
    ]
)

// No foreign key to project or config_revision, as on run: releases outlive the revision they were read
// against, and ingest never writes a project row (.plan/10 §8.1, Implementation Notes).
export const release = pgTable(
    'release',
    {
        id: uuid('id').primaryKey(),
        orgId: uuid('org_id').notNull(),
        projectId: uuid('project_id').notNull(),
        releaseTypeId: text('release_type_id').notNull(),
        tag: text('tag').notNull(),
        version: jsonb('version').notNull(),
        // Compared byte by byte, as SQLite does, whatever the database's collation (10 §8.4).
        versionSort: byteText('version_sort').notNull(),
        commitSha: text('commit_sha'),
        ref: text('ref'),
        url: text('url'),
        buildUrl: text('build_url'),
        status: text('status').notNull(),
        source: text('source').notNull(),
        fields: jsonb('fields').notNull().default({}),
        revision: integer('revision').notNull().default(1),
        configRevisionId: uuid('config_revision_id').notNull(),
        changesCount: integer('changes_count').notNull().default(0),
        authors: jsonb('authors').notNull().default([]),
        announcedBy: text('announced_by').notNull(),
        supersededBy: uuid('superseded_by').references((): AnyPgColumn => release.id),
        // Kept in step with SQLite; Postgres decides winners with RETURNING inside a transaction.
        opToken: text('op_token'),
        // Up by one on every write: a re-announce that read an older row loses (D-10.28).
        rowVersion: integer('row_version').notNull().default(1),
        // A superseded release rebuilt, its new build not finished: a restore makes it building (D-03.24).
        buildPending: boolean('build_pending').notNull().default(false),
        // The CI run attempt of the build's latest result, when its source gave one (D-03.32).
        buildAttempt: integer('build_attempt'),
        enrichedAt: timestamp('enriched_at', tz),
        readyAt: timestamp('ready_at', tz),
        // Milliseconds, as a JavaScript Date and a page position hold them: finer times would put releases
        // between two positions, on no page (D-09.29).
        createdAt: timestamp('created_at', { ...tz, precision: 3 }).notNull(),
        updatedAt: timestamp('updated_at', tz).notNull()
    },
    (t) => [
        check('release_status_check', releaseStatusCheck),
        check('release_source_check', releaseSourceCheck),
        check('release_build_attempt_positive', sql`build_attempt IS NULL OR build_attempt >= 1`),
        uniqueIndex('release_project_type_tag').on(t.projectId, t.releaseTypeId, t.tag),
        index('release_recent').on(t.projectId, t.createdAt.desc()),
        index('release_by_version').on(t.projectId, t.releaseTypeId, t.status, t.versionSort.desc()),
        index('release_superseded_by').on(t.supersededBy),
        index('release_org_recent').on(t.orgId, t.createdAt.desc())
    ]
)

export const releaseEvent = pgTable(
    'release_event',
    {
        id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
        orgId: uuid('org_id').notNull(),
        releaseId: uuid('release_id')
            .notNull()
            .references(() => release.id, { onDelete: 'cascade' }),
        type: text('type').notNull(),
        payload: jsonb('payload').notNull().default({}),
        actor: text('actor').notNull(),
        createdAt: timestamp('created_at', tz).notNull()
    },
    (t) => [
        check('release_event_type_check', releaseEventTypeCheck),
        index('release_event_release').on(t.releaseId, t.id)
    ]
)

// The commits a release holds, newest first (.plan/10 §8.3). A later build replaces them all.
export const change = pgTable(
    'change',
    {
        id: uuid('id').primaryKey(),
        orgId: uuid('org_id').notNull(),
        releaseId: uuid('release_id')
            .notNull()
            .references(() => release.id, { onDelete: 'cascade' }),
        position: integer('position').notNull(),
        // Empty when the caller sent none.
        sha: text('sha').notNull(),
        // No address is kept: nothing reads one.
        authorName: text('author_name'),
        authorLogin: text('author_login'),
        // The first line.
        message: text('message').notNull(),
        prNumber: integer('pr_number'),
        prUrl: text('pr_url'),
        issueKeys: jsonb('issue_keys').notNull().default([]),
        committedAt: timestamp('committed_at', tz)
    },
    (t) => [uniqueIndex('change_release_position').on(t.releaseId, t.position)]
)

/**
 * Instance-wide settings (.plan/10 §11.5). While setup is pending, one `setup_token:<hash>` row per token a
 * server start issued (several valid at once, at most MAX_SETUP_TOKENS); once it completes, `setup_completed`
 * and no token rows (12 D-12.24, D-12.25).
 */
export const instanceSetting = pgTable('instance_setting', {
    key: text('key').primaryKey(),
    value: jsonb('value').notNull(),
    updatedAt: timestamp('updated_at', tz).notNull()
})

/**
 * API tokens (.plan/10 §6.5, 12 §7): only the SHA-256 of a token is kept, as lowercase hex like
 * run.callback_token_hash (D-10.26). No foreign key to the Better Auth tables: `user_id` and `created_by`
 * are kept as ids.
 */
export const apiToken = pgTable(
    'api_token',
    {
        id: uuid('id').primaryKey(),
        orgId: uuid('org_id').notNull(),
        kind: text('kind').notNull(),
        projectId: uuid('project_id').references(() => project.id, { onDelete: 'cascade' }),
        userId: uuid('user_id'),
        name: text('name').notNull(),
        prefix: text('prefix').notNull(),
        last4: text('last4').notNull(),
        tokenHash: text('token_hash').notNull(),
        scopes: jsonb('scopes').notNull(),
        source: text('source').notNull().default('manual'),
        expiresAt: timestamp('expires_at', tz).notNull(),
        lastUsedAt: timestamp('last_used_at', tz),
        lastUsedIp: text('last_used_ip'),
        revokedAt: timestamp('revoked_at', tz),
        createdBy: uuid('created_by'),
        createdAt: timestamp('created_at', tz).notNull()
    },
    (t) => [
        check('api_token_kind_check', apiTokenKindCheck),
        check('api_token_source_check', apiTokenSourceCheck),
        check('api_token_owner_check', apiTokenOwnerCheck),
        uniqueIndex('api_token_hash').on(t.tokenHash),
        // The Tokens page: an organization's or a project's tokens, newest first.
        index('api_token_org_recent').on(t.orgId, t.createdAt),
        index('api_token_project_recent').on(t.projectId, t.createdAt)
    ]
)

// An organization's connections to other systems (.plan/10 §6.1): what is not secret, as the connector reads it.
// Their secrets are in `secret`, scope `connection:<id>`. No foreign key to the organization, as on project.
export const connection = pgTable(
    'connection',
    {
        id: uuid('id').primaryKey(),
        orgId: uuid('org_id').notNull(),
        kind: text('kind').notNull(),
        name: text('name').notNull(),
        config: jsonb('config').notNull().default({}),
        status: text('status').notNull().default('pending'),
        statusDetail: text('status_detail'),
        // What names the sentences of `statusDetail`, as JSON: null where nothing does.
        statusWords: text('status_words'),
        connectorVersion: text('connector_version').notNull(),
        lastCheckedAt: timestamp('last_checked_at', tz),
        createdBy: uuid('created_by'),
        // As on SQLite: the projects that may use it, a list of ids, or null for every project.
        projectIds: jsonb('project_ids'),
        protectedOnly: boolean('protected_only').notNull().default(false),
        // Up by one on every write: an update that read an older one loses, and writes none of its secrets.
        rowVersion: integer('row_version').notNull().default(1),
        // Kept in step with SQLite; Postgres decides winners with RETURNING inside a transaction.
        opToken: text('op_token'),
        createdAt: timestamp('created_at', tz).notNull(),
        updatedAt: timestamp('updated_at', tz).notNull()
    },
    (t) => [
        check('connection_status_check', connectionStatusCheck),
        uniqueIndex('connection_org_name').on(t.orgId, t.name),
        // What a usage's foreign key points at: the connection within its organization.
        uniqueIndex('connection_org_id').on(t.orgId, t.id),
        index('connection_org_kind').on(t.orgId, t.kind)
    ]
)

// Who holds which project role (.plan/10 §5.2, 12 §12.1): org roles live with Better Auth's members, project
// roles here, never in the config document (D-17). A binding past `expires_at` grants nothing.
export const roleBinding = pgTable(
    'role_binding',
    {
        id: uuid('id').primaryKey(),
        orgId: uuid('org_id').notNull(),
        projectId: uuid('project_id').notNull(),
        subjectType: text('subject_type').notNull().default('user'),
        subjectId: text('subject_id').notNull(),
        role: text('role').notNull(),
        expiresAt: timestamp('expires_at', tz),
        createdBy: text('created_by'),
        createdAt: timestamp('created_at', tz).notNull()
    },
    (t) => [
        check('role_binding_subject_check', sql`subject_type IN ('user', 'team')`),
        check('role_binding_role_check', projectRoleCheck),
        uniqueIndex('role_binding_key').on(t.projectId, t.subjectType, t.subjectId, t.role),
        index('role_binding_subject').on(t.orgId, t.subjectType, t.subjectId)
    ]
)

// A card Grant posted to a channel (.plan/10 §10.1): where it is, to update it in place, or reply in its thread.
// One row per project, channel and card key. `platform_ref` is null while a card job is posting it; a lease
// lets one card job at a time post or update it, so cards are never posted twice nor updated out of order.
export const cardMessage = pgTable(
    'card_message',
    {
        id: uuid('id').primaryKey(),
        orgId: uuid('org_id').notNull(),
        projectId: uuid('project_id').notNull(),
        channelId: text('channel_id').notNull(),
        connectionId: uuid('connection_id').notNull(),
        cardKey: text('card_key').notNull(),
        updateMode: text('update_mode').notNull(),
        releaseId: uuid('release_id'),
        // The run the card shows.
        runId: uuid('run_id'),
        // SHA-256, as hex, of what was last sent and of what the channel last refused for good.
        renderHash: text('render_hash'),
        refusedHash: text('refused_hash'),
        threadKey: text('thread_key'),
        // Where it was posted, and how: a card moved elsewhere is posted anew, not edited where it was.
        target: text('target'),
        channelMode: text('channel_mode'),
        platformRef: jsonb('platform_ref'),
        lastEvent: text('last_event'),
        // Up by one each time a card job sends the card (D-10.32).
        seq: integer('seq').notNull().default(0),
        // The release row version the card shows: the same event of the same release unchanged is not sent again.
        releaseVersion: integer('release_version'),
        // The release revision it shows: a thread or `new` channel hears of a rebuild of the same event.
        releaseRevision: integer('release_revision'),
        configRevisionId: uuid('config_revision_id'),
        leaseBy: text('lease_by'),
        // What the holder is sending (its event and where), and what a holder whose lease lapsed unrecorded was
        // sending: that may be there, sent by a holder that could not record it. Kept until a record.
        leaseSend: text('lease_send'),
        lapsedSend: text('lapsed_send'),
        leaseUntil: timestamp('lease_until', tz),
        createdAt: timestamp('created_at', tz).notNull(),
        updatedAt: timestamp('updated_at', tz).notNull()
    },
    (t) => [
        check('card_message_update_mode_check', cardUpdateModeCheck),
        check('card_message_channel_mode_check', cardChannelModeCheck),
        uniqueIndex('card_message_key').on(t.projectId, t.channelId, t.cardKey),
        index('card_message_release').on(t.releaseId)
    ]
)

// Secrets, sealed (.plan/10 §6.2, 13 §8): the value under a data key of its own, which the master key wraps.
export const secret = pgTable(
    'secret',
    {
        id: uuid('id').primaryKey(),
        orgId: uuid('org_id').notNull(),
        // 'org', 'project:<id>' or 'connection:<id>' (D-10.15).
        scope: text('scope').notNull(),
        name: text('name').notNull(),
        ciphertext: text('ciphertext').notNull(),
        wrappedDek: text('wrapped_dek').notNull(),
        kekId: text('kek_id').notNull(),
        version: integer('version').notNull().default(1),
        fingerprint: text('fingerprint').notNull(),
        createdBy: uuid('created_by'),
        createdAt: timestamp('created_at', tz).notNull(),
        updatedBy: uuid('updated_by'),
        updatedAt: timestamp('updated_at', tz).notNull()
    },
    (t) => [
        check('secret_version_check', secretVersionCheck),
        check('secret_name_check', sql`name ~ '^[A-Z][A-Z0-9_]{0,63}$'`),
        uniqueIndex('secret_org_scope_name').on(t.orgId, t.scope, t.name),
        index('secret_kek').on(t.kekId)
    ]
)

/**
 * One action of an organization, recorded for good. No foreign key to project: the record outlives the
 * project. `payload` holds what the action needs, never a secret. The migration adds triggers that refuse
 * to change or remove a row: the table takes plain inserts, and an unsealed row may be sealed once, by an
 * UPDATE. Never write it with ON CONFLICT or OR IGNORE: SQLite refuses an id that is already there either way.
 */
export const auditEvent = pgTable(
    'audit_event',
    {
        id: uuid('id').primaryKey(),
        orgId: uuid('org_id')
            .notNull()
            .references(() => authOrganization.id, { onDelete: 'cascade' }),
        // Given with the hash chain when the row is sealed, so a page of history has an order it keeps.
        seq: bigint('seq', { mode: 'number' }),
        // Milliseconds, as a page position holds them: finer times would put events between two positions
        // and on no page.
        occurredAt: timestamp('occurred_at', { ...tz, precision: 3 }).notNull(),
        actorType: text('actor_type').notNull(),
        // An id: a user, token, run token, connection or agent id, never a name or an email address.
        actorId: text('actor_id').notNull(),
        ip: text('ip'),
        userAgent: text('user_agent'),
        // No check: the catalogue of actions grows.
        action: text('action').notNull(),
        subjectType: text('subject_type').notNull(),
        subjectId: text('subject_id').notNull(),
        projectId: uuid('project_id'),
        payload: jsonb('payload').notNull().default({}),
        // Lowercase hex of the chain's previous hash, the row's own hash, and when it was sealed.
        prevHash: text('prev_hash'),
        hash: text('hash'),
        sealedAt: timestamp('sealed_at', { ...tz, precision: 3 })
    },
    (t) => [
        check('audit_event_actor_type_check', auditActorTypeCheck),
        check('audit_event_seal_check', auditEventSealCheck),
        uniqueIndex('audit_event_org_seq').on(t.orgId, t.seq),
        // Newest first of an organization, a project, an actor and an action, and what is subject to a seal.
        index('audit_event_recent').on(t.orgId, t.occurredAt, t.id),
        index('audit_event_project').on(t.orgId, t.projectId, t.occurredAt, t.id),
        index('audit_event_actor').on(t.orgId, t.actorId, t.occurredAt, t.id),
        index('audit_event_action').on(t.orgId, t.action, t.occurredAt, t.id),
        index('audit_event_subject').on(t.orgId, t.subjectType, t.subjectId),
        index('audit_event_unsealed').on(t.orgId, t.occurredAt, t.id).where(auditEventUnsealedPredicate)
    ]
)
