// SPDX-License-Identifier: Apache-2.0
// SQLite and D1 schema. Spike subset of .plan/10 §7 (project, config), §9.1 (run) and §11.1 (job);
// Phase 1 completes it.
// Types follow .plan/10 §3.2: uuid and timestamps as text, json as text checked with json_valid.

import { sql } from 'drizzle-orm'
import {
    type AnySQLiteColumn,
    check,
    index,
    integer,
    primaryKey,
    sqliteTable,
    text,
    uniqueIndex
} from 'drizzle-orm/sqlite-core'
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
import { authOrganization } from './sqlite-auth.ts'

// Keep GLOB short for D1. Reject NUL explicitly; length(text) stops there.
const storedTime = (column: 'created_at' | 'step_up_at' | 'occurred_at' | 'sealed_at') => {
    const value = sql.identifier(column)
    return sql`coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', ${value}, '+0 seconds') = ${value}
        AND ${value} >= '0001-01-01T00:00:00.000Z', 0)`
}

const storedUuid = (column: 'id' | 'subject_id' | 'approver_id' | 'project_id') => {
    const value = sql.identifier(column)
    return sql`typeof(${value}) = 'text' AND length(${value}) = 36 AND instr(${value}, char(0)) = 0
        AND ${value} GLOB '????????-????-????-????-????????????'
        AND length(replace(${value}, '-', '')) = 32 AND ${value} NOT GLOB '*[^0-9a-f-]*'`
}

export const run = sqliteTable(
    'run',
    {
        id: text('id').primaryKey(),
        orgId: text('org_id').notNull(),
        projectId: text('project_id').notNull(),
        number: integer('number').notNull(),
        actionId: text('action_id').notNull(),
        releaseId: text('release_id').notNull(),
        environmentId: text('environment_id'),
        status: text('status').notNull(),
        lockKey: text('lock_key'),
        envKey: text('env_key'),
        envExclusive: integer('env_exclusive', { mode: 'boolean' }).notNull().default(false),
        // Set by the statement that last wrote the row, so the side effects in the same atomic group
        // can tell whether it was their own write that won (.plan/10 §12.2).
        opToken: text('op_token'),
        actorId: text('actor_id').notNull(),
        source: text('source').notNull(),
        idempotencyKey: text('idempotency_key'),
        requestHash: text('request_hash'),
        configRevisionId: text('config_revision_id'),
        releaseRevision: integer('release_revision'),
        inputs: text('inputs'),
        reason: text('reason'),
        approvalsRequired: integer('approvals_required').notNull().default(0),
        expiresAt: text('expires_at'),
        queuedAt: text('queued_at'),
        dispatchAt: text('dispatch_at'),
        // Dispatch and result (.plan/10 §9.1). The token hash is lowercase hex SHA-256.
        externalRef: text('external_ref'),
        executorState: text('executor_state'),
        dispatchUncertain: integer('dispatch_uncertain', { mode: 'boolean' }).notNull().default(false),
        callbackTokenHash: text('callback_token_hash'),
        callbackTokenExpiresAt: text('callback_token_expires_at'),
        result: text('result'),
        startedAt: text('started_at'),
        finishedAt: text('finished_at'),
        timeoutAt: text('timeout_at'),
        nextReconcileAt: text('next_reconcile_at'),
        createdAt: text('created_at').notNull(),
        updatedAt: text('updated_at').notNull(),
        version: integer('version').notNull().default(1),
        // The `version` a card job was last queued for.
        cardVersion: integer('card_version').notNull().default(0),
        // What the run's card shows of its release, as it was at admission: a rebuild overwrites the release's
        // row. Null for a run it was not kept for. Never a secret. No json_valid check, as adding one rebuilds
        // `run`, so the store has to validate what it writes and reads.
        releaseSnapshot: text('release_snapshot')
    },
    (t) => [
        check('run_status_check', runStatusCheck),
        check('run_source_check', runSourceCheck),
        check('run_env_exclusive_bool', sql`env_exclusive IN (0, 1)`),
        check('run_dispatch_uncertain_bool', sql`dispatch_uncertain IN (0, 1)`),
        check('run_external_ref_json', sql`external_ref IS NULL OR json_valid(external_ref)`),
        check('run_executor_state_json', sql`executor_state IS NULL OR json_valid(executor_state)`),
        check('run_result_json', sql`result IS NULL OR json_valid(result)`),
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
            t.number
        ),
        index('run_release').on(t.releaseId, t.createdAt),
        index('run_project_recent').on(t.projectId, t.createdAt),
        index('run_reconcile').on(t.nextReconcileAt).where(reconcilePredicate),
        index('run_card_due').on(t.id).where(runCardDuePredicate)
    ]
)

// Run decisions only. The writer must prove run ownership and approver eligibility before recording a vote.
export const approval = sqliteTable(
    'approval',
    {
        id: text('id').primaryKey(),
        orgId: text('org_id')
            .notNull()
            .references(() => authOrganization.id, { onDelete: 'cascade' }),
        subjectType: text('subject_type').notNull(),
        subjectId: text('subject_id').notNull(),
        kind: text('kind').notNull().default('standard'),
        decision: text('decision').notNull(),
        // Keep the historical actor ID after an account is deleted (13 §17.2).
        approverId: text('approver_id').notNull(),
        comment: text('comment'),
        source: text('source').notNull(),
        stepUpAt: text('step_up_at'),
        createdAt: text('created_at').notNull()
    },
    (t) => [
        // The type check also disallows NULL in SQLite's non-integer primary key.
        check('approval_id_uuid', storedUuid('id')),
        check('approval_subject_id_uuid', storedUuid('subject_id')),
        check('approval_approver_id_uuid', storedUuid('approver_id')),
        check('approval_subject_type_check', approvalSubjectCheck),
        check('approval_kind_check', approvalKindCheck),
        check('approval_decision_check', approvalDecisionCheck),
        check('approval_source_check', approvalSourceCheck),
        check('approval_created_at_check', storedTime('created_at')),
        check('approval_step_up_at_check', sql`step_up_at IS NULL OR ${storedTime('step_up_at')}`),
        uniqueIndex('approval_one_decision').on(t.subjectType, t.subjectId, t.kind, t.approverId),
        index('approval_org').on(t.orgId),
        index('approval_approver').on(t.approverId)
    ]
)

export const runEvent = sqliteTable(
    'run_event',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        orgId: text('org_id').notNull(),
        runId: text('run_id')
            .notNull()
            .references(() => run.id, { onDelete: 'cascade' }),
        type: text('type').notNull(),
        fromStatus: text('from_status'),
        toStatus: text('to_status'),
        payload: text('payload').notNull().default('{}'),
        actor: text('actor').notNull(),
        createdAt: text('created_at').notNull()
    },
    (t) => [
        check('run_event_type_check', runEventTypeCheck),
        check('run_event_payload_json', sql`json_valid(payload)`),
        index('run_event_run').on(t.runId, t.id)
    ]
)

export const job = sqliteTable(
    'job',
    {
        id: text('id').primaryKey(),
        orgId: text('org_id'),
        type: text('type').notNull(),
        payload: text('payload').notNull(),
        status: text('status').notNull().default('pending'),
        priority: integer('priority').notNull().default(0),
        runAt: text('run_at').notNull(),
        attempts: integer('attempts').notNull().default(0),
        maxAttempts: integer('max_attempts').notNull().default(5),
        lockedBy: text('locked_by'),
        lockedUntil: text('locked_until'),
        lastError: text('last_error'),
        dedupeKey: text('dedupe_key'),
        createdAt: text('created_at').notNull(),
        updatedAt: text('updated_at').notNull(),
        finishedAt: text('finished_at')
    },
    (t) => [
        check('job_status_check', jobStatusCheck),
        check('job_payload_json', sql`json_valid(payload)`),
        check('job_last_error_json', sql`last_error IS NULL OR json_valid(last_error)`),
        uniqueIndex('job_dedupe_open').on(t.dedupeKey).where(jobOpenPredicate),
        // SQLite walks an index backwards for ORDER BY … DESC, so column order needs no DESC here.
        index('job_ready').on(t.priority, t.runAt).where(sql`status = 'pending'`)
    ]
)

export const project = sqliteTable(
    'project',
    {
        id: text('id').primaryKey(),
        orgId: text('org_id').notNull(),
        slug: text('slug').notNull(),
        name: text('name').notNull(),
        icon: text('icon'),
        color: text('color'),
        description: text('description'),
        // No foreign key: it would make project and config_revision depend on each other (.plan/10 §7.1).
        publishedRevisionId: text('published_revision_id'),
        revisionSeq: integer('revision_seq').notNull().default(0),
        archivedAt: text('archived_at'),
        createdAt: text('created_at').notNull(),
        updatedAt: text('updated_at').notNull()
    },
    (t) => [uniqueIndex('project_org_slug').on(t.orgId, t.slug)]
)

export const configRevision = sqliteTable(
    'config_revision',
    {
        id: text('id').primaryKey(),
        orgId: text('org_id').notNull(),
        projectId: text('project_id')
            .notNull()
            .references(() => project.id, { onDelete: 'cascade' }),
        number: integer('number'),
        status: text('status').notNull(),
        schemaVersion: integer('schema_version').notNull(),
        document: text('document').notNull(),
        documentHash: text('document_hash'),
        baseRevisionId: text('base_revision_id'),
        draftVersion: integer('draft_version').notNull().default(1),
        changeSummary: text('change_summary'),
        requiresApproval: integer('requires_approval', { mode: 'boolean' }).notNull().default(false),
        opToken: text('op_token'),
        authorId: text('author_id'),
        /** Everyone who opened, saved or submitted the revision: none of them may approve it (12 §17.3). */
        editors: text('editors').notNull().default('[]'),
        /** Why the revision came back from approval, by whom and when, until it is submitted again (12 §17.2). */
        rejection: text('rejection'),
        publishedBy: text('published_by'),
        publishedAt: text('published_at'),
        createdAt: text('created_at').notNull(),
        updatedAt: text('updated_at').notNull()
    },
    (t) => [
        check('config_revision_status_check', revisionStatusCheck),
        check('config_revision_document_json', sql`json_valid(document)`),
        check('config_revision_summary_json', sql`change_summary IS NULL OR json_valid(change_summary)`),
        check('config_revision_editors_json', sql`json_valid(editors) AND json_type(editors) = 'array'`),
        check('config_revision_rejection_json', sql`rejection IS NULL OR json_valid(rejection)`),
        uniqueIndex('config_revision_number').on(t.projectId, t.number),
        uniqueIndex('config_revision_one_open').on(t.projectId).where(openRevisionPredicate),
        index('config_revision_history').on(t.projectId, t.number).where(sql`number IS NOT NULL`)
    ]
)

const projectionColumns = {
    projectId: text('project_id')
        .notNull()
        .references(() => project.id, { onDelete: 'cascade' }),
    orgId: text('org_id').notNull(),
    revisionId: text('revision_id').notNull()
}

export const projectEnvironment = sqliteTable(
    'project_environment',
    {
        ...projectionColumns,
        environmentId: text('environment_id').notNull(),
        name: text('name').notNull(),
        orderIndex: integer('order_index').notNull(),
        color: text('color'),
        protected: integer('protected', { mode: 'boolean' }).notNull()
    },
    (t) => [primaryKey({ columns: [t.projectId, t.environmentId] })]
)

export const projectReleaseType = sqliteTable(
    'project_release_type',
    {
        ...projectionColumns,
        releaseTypeId: text('release_type_id').notNull(),
        name: text('name').notNull(),
        sourceKinds: text('source_kinds').notNull(),
        tagPattern: text('tag_pattern').notNull(),
        tagSyntax: text('tag_syntax').notNull(),
        versionScheme: text('version_scheme').notNull()
    },
    (t) => [primaryKey({ columns: [t.projectId, t.releaseTypeId] })]
)

export const projectAction = sqliteTable(
    'project_action',
    {
        ...projectionColumns,
        actionId: text('action_id').notNull(),
        label: text('label').notNull(),
        style: text('style').notNull(),
        orderIndex: integer('order_index').notNull(),
        executorKind: text('executor_kind').notNull(),
        connectionId: text('connection_id'),
        environmentIds: text('environment_ids').notNull(),
        releaseTypeIds: text('release_type_ids').notNull(),
        lockScope: text('lock_scope').notNull(),
        lockGroup: text('lock_group').notNull()
    },
    (t) => [
        primaryKey({ columns: [t.projectId, t.actionId] }),
        index('project_action_connection').on(t.connectionId)
    ]
)

export const projectChannel = sqliteTable(
    'project_channel',
    {
        ...projectionColumns,
        channelId: text('channel_id').notNull(),
        kind: text('kind').notNull(),
        connectionId: text('connection_id'),
        target: text('target').notNull(),
        mode: text('mode').notNull()
    },
    (t) => [
        primaryKey({ columns: [t.projectId, t.channelId] }),
        check('project_channel_mode_check', channelModeCheck),
        index('project_channel_connection').on(t.connectionId)
    ]
)

export const projectConnectionUsage = sqliteTable(
    'project_connection_usage',
    {
        ...projectionColumns,
        connectionId: text('connection_id').notNull(),
        path: text('path').notNull()
    },
    (t) => [
        primaryKey({ columns: [t.projectId, t.path] }),
        index('project_connection_usage_connection').on(t.connectionId)
    ]
)

// No foreign key to project or config_revision, as on run: releases outlive the revision they were read
// against, and ingest never writes a project row (.plan/10 §8.1, Implementation Notes).
export const release = sqliteTable(
    'release',
    {
        id: text('id').primaryKey(),
        orgId: text('org_id').notNull(),
        projectId: text('project_id').notNull(),
        releaseTypeId: text('release_type_id').notNull(),
        tag: text('tag').notNull(),
        version: text('version').notNull(),
        versionSort: text('version_sort').notNull(),
        commitSha: text('commit_sha'),
        ref: text('ref'),
        url: text('url'),
        buildUrl: text('build_url'),
        status: text('status').notNull(),
        source: text('source').notNull(),
        fields: text('fields').notNull().default('{}'),
        revision: integer('revision').notNull().default(1),
        configRevisionId: text('config_revision_id').notNull(),
        changesCount: integer('changes_count').notNull().default(0),
        authors: text('authors').notNull().default('[]'),
        announcedBy: text('announced_by').notNull(),
        supersededBy: text('superseded_by').references((): AnySQLiteColumn => release.id),
        // As on run: lets the side effects in the same atomic group tell that their own write won.
        opToken: text('op_token'),
        // Up by one on every write: a re-announce that read an older row loses (D-10.28).
        rowVersion: integer('row_version').notNull().default(1),
        // A superseded release rebuilt, its new build not finished: a restore makes it building (D-03.24).
        buildPending: integer('build_pending', { mode: 'boolean' }).notNull().default(false),
        // The CI run attempt of the build's latest result, when its source gave one (D-03.32).
        buildAttempt: integer('build_attempt'),
        enrichedAt: text('enriched_at'),
        readyAt: text('ready_at'),
        createdAt: text('created_at').notNull(),
        updatedAt: text('updated_at').notNull()
    },
    (t) => [
        check('release_status_check', releaseStatusCheck),
        check('release_source_check', releaseSourceCheck),
        check('release_version_json', sql`json_valid(version)`),
        check('release_fields_json', sql`json_valid(fields)`),
        check('release_authors_json', sql`json_valid(authors)`),
        check('release_build_pending_bool', sql`build_pending IN (0, 1)`),
        check('release_build_attempt_positive', sql`build_attempt IS NULL OR build_attempt >= 1`),
        uniqueIndex('release_project_type_tag').on(t.projectId, t.releaseTypeId, t.tag),
        index('release_recent').on(t.projectId, t.createdAt),
        index('release_by_version').on(t.projectId, t.releaseTypeId, t.status, t.versionSort),
        index('release_superseded_by').on(t.supersededBy),
        index('release_org_recent').on(t.orgId, t.createdAt)
    ]
)

export const releaseEvent = sqliteTable(
    'release_event',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        orgId: text('org_id').notNull(),
        releaseId: text('release_id')
            .notNull()
            .references(() => release.id, { onDelete: 'cascade' }),
        type: text('type').notNull(),
        payload: text('payload').notNull().default('{}'),
        actor: text('actor').notNull(),
        createdAt: text('created_at').notNull()
    },
    (t) => [
        check('release_event_type_check', releaseEventTypeCheck),
        check('release_event_payload_json', sql`json_valid(payload)`),
        index('release_event_release').on(t.releaseId, t.id)
    ]
)

// The commits a release holds, newest first (.plan/10 §8.3). A later build replaces them all.
export const change = sqliteTable(
    'change',
    {
        id: text('id').primaryKey(),
        orgId: text('org_id').notNull(),
        releaseId: text('release_id')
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
        issueKeys: text('issue_keys').notNull().default('[]'),
        committedAt: text('committed_at')
    },
    (t) => [
        check('change_issue_keys_json', sql`json_valid(issue_keys)`),
        uniqueIndex('change_release_position').on(t.releaseId, t.position)
    ]
)

/**
 * Instance-wide settings (.plan/10 §11.5). While setup is pending, one `setup_token:<hash>` row per token a
 * server start issued (several valid at once, at most MAX_SETUP_TOKENS); once it completes, `setup_completed`
 * and no token rows (12 D-12.24, D-12.25). Values are JSON.
 */
export const instanceSetting = sqliteTable(
    'instance_setting',
    {
        key: text('key').primaryKey(),
        value: text('value').notNull(),
        updatedAt: text('updated_at').notNull()
    },
    () => [check('instance_setting_value_json', sql`json_valid(value)`)]
)

/**
 * API tokens (.plan/10 §6.5, 12 §7): only the SHA-256 of a token is kept, as lowercase hex like
 * run.callback_token_hash (D-10.26). No foreign key to the Better Auth tables: `user_id` and `created_by`
 * are kept as ids.
 */
export const apiToken = sqliteTable(
    'api_token',
    {
        id: text('id').primaryKey(),
        orgId: text('org_id').notNull(),
        kind: text('kind').notNull(),
        projectId: text('project_id').references(() => project.id, { onDelete: 'cascade' }),
        userId: text('user_id'),
        name: text('name').notNull(),
        prefix: text('prefix').notNull(),
        last4: text('last4').notNull(),
        tokenHash: text('token_hash').notNull(),
        scopes: text('scopes').notNull(),
        source: text('source').notNull().default('manual'),
        expiresAt: text('expires_at').notNull(),
        lastUsedAt: text('last_used_at'),
        lastUsedIp: text('last_used_ip'),
        revokedAt: text('revoked_at'),
        createdBy: text('created_by'),
        createdAt: text('created_at').notNull()
    },
    (t) => [
        check('api_token_kind_check', apiTokenKindCheck),
        check('api_token_source_check', apiTokenSourceCheck),
        check('api_token_owner_check', apiTokenOwnerCheck),
        check('api_token_scopes_json', sql`json_valid(scopes)`),
        uniqueIndex('api_token_hash').on(t.tokenHash),
        // The Tokens page: an organization's or a project's tokens, newest first.
        index('api_token_org_recent').on(t.orgId, t.createdAt),
        index('api_token_project_recent').on(t.projectId, t.createdAt)
    ]
)

// An organization's connections to other systems (.plan/10 §6.1): what is not secret, as the connector reads it.
// Their secrets are in `secret`, scope `connection:<id>`. No foreign key to the organization, as on project.
export const connection = sqliteTable(
    'connection',
    {
        id: text('id').primaryKey(),
        orgId: text('org_id').notNull(),
        kind: text('kind').notNull(),
        name: text('name').notNull(),
        config: text('config').notNull().default('{}'),
        status: text('status').notNull().default('pending'),
        statusDetail: text('status_detail'),
        // What names the sentences of `statusDetail`, as JSON: null where nothing does.
        statusWords: text('status_words'),
        connectorVersion: text('connector_version').notNull(),
        lastCheckedAt: text('last_checked_at'),
        createdBy: text('created_by'),
        // The projects that may use it, a JSON list of ids; null is every project. No json_valid check, as
        // adding one rebuilds the table: what is not such a list is read as no project.
        projectIds: text('project_ids'),
        // Its actions are sent only to a protected environment. A number, so that all but 0 reads as that.
        protectedOnly: integer('protected_only').notNull().default(0),
        // Up by one on every write: an update that read an older one loses, and writes none of its secrets.
        rowVersion: integer('row_version').notNull().default(1),
        // As on release: lets the secret writes of the same atomic group tell that their own write won.
        opToken: text('op_token'),
        createdAt: text('created_at').notNull(),
        updatedAt: text('updated_at').notNull()
    },
    (t) => [
        check('connection_status_check', connectionStatusCheck),
        check('connection_config_json', sql`json_valid(config)`),
        uniqueIndex('connection_org_name').on(t.orgId, t.name),
        index('connection_org_kind').on(t.orgId, t.kind)
    ]
)

// Who holds which project role (.plan/10 §5.2, 12 §12.1): org roles live with Better Auth's members, project
// roles here, never in the config document (D-17). A binding past `expires_at` grants nothing.
export const roleBinding = sqliteTable(
    'role_binding',
    {
        id: text('id').primaryKey(),
        orgId: text('org_id').notNull(),
        projectId: text('project_id').notNull(),
        subjectType: text('subject_type').notNull().default('user'),
        subjectId: text('subject_id').notNull(),
        role: text('role').notNull(),
        expiresAt: text('expires_at'),
        createdBy: text('created_by'),
        createdAt: text('created_at').notNull()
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
export const cardMessage = sqliteTable(
    'card_message',
    {
        id: text('id').primaryKey(),
        orgId: text('org_id').notNull(),
        projectId: text('project_id').notNull(),
        channelId: text('channel_id').notNull(),
        connectionId: text('connection_id').notNull(),
        cardKey: text('card_key').notNull(),
        updateMode: text('update_mode').notNull(),
        releaseId: text('release_id'),
        // The run the card shows.
        runId: text('run_id'),
        // SHA-256, as hex, of what was last sent and of what the channel last refused for good.
        renderHash: text('render_hash'),
        refusedHash: text('refused_hash'),
        threadKey: text('thread_key'),
        // Where it was posted, and how: a card moved elsewhere is posted anew, not edited where it was.
        target: text('target'),
        channelMode: text('channel_mode'),
        platformRef: text('platform_ref'),
        lastEvent: text('last_event'),
        // Up by one each time a card job sends the card (D-10.32).
        seq: integer('seq').notNull().default(0),
        // The release row version the card shows: the same event of the same release unchanged is not sent again.
        releaseVersion: integer('release_version'),
        // The release revision it shows: a thread or `new` channel hears of a rebuild of the same event.
        releaseRevision: integer('release_revision'),
        configRevisionId: text('config_revision_id'),
        leaseBy: text('lease_by'),
        // What the holder is sending (its event and where), and what a holder whose lease lapsed unrecorded was
        // sending: that may be there, sent by a holder that could not record it. Kept until a record.
        leaseSend: text('lease_send'),
        lapsedSend: text('lapsed_send'),
        leaseUntil: text('lease_until'),
        createdAt: text('created_at').notNull(),
        updatedAt: text('updated_at').notNull()
    },
    (t) => [
        check('card_message_update_mode_check', cardUpdateModeCheck),
        check('card_message_channel_mode_check', cardChannelModeCheck),
        check('card_message_platform_ref_json', sql`platform_ref IS NULL OR json_valid(platform_ref)`),
        uniqueIndex('card_message_key').on(t.projectId, t.channelId, t.cardKey),
        index('card_message_release').on(t.releaseId)
    ]
)

// Secrets, sealed (.plan/10 §6.2, 13 §8): the value under a data key of its own, which the master key wraps.
export const secret = sqliteTable(
    'secret',
    {
        id: text('id').primaryKey(),
        orgId: text('org_id').notNull(),
        // 'org', 'project:<id>' or 'connection:<id>' (D-10.15).
        scope: text('scope').notNull(),
        name: text('name').notNull(),
        ciphertext: text('ciphertext').notNull(),
        wrappedDek: text('wrapped_dek').notNull(),
        kekId: text('kek_id').notNull(),
        version: integer('version').notNull().default(1),
        fingerprint: text('fingerprint').notNull(),
        createdBy: text('created_by'),
        createdAt: text('created_at').notNull(),
        updatedBy: text('updated_by'),
        updatedAt: text('updated_at').notNull()
    },
    (t) => [
        check('secret_version_check', secretVersionCheck),
        // The name rule Postgres checks with `~ '^[A-Z][A-Z0-9_]{0,63}$'`, in GLOB, which SQLite and D1 have.
        check(
            'secret_name_check',
            sql`length(name) BETWEEN 1 AND 64 AND name GLOB '[A-Z]*' AND name NOT GLOB '*[^A-Z0-9_]*'`
        ),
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
export const auditEvent = sqliteTable(
    'audit_event',
    {
        id: text('id').primaryKey(),
        orgId: text('org_id')
            .notNull()
            .references(() => authOrganization.id, { onDelete: 'cascade' }),
        // Given with the hash chain when the row is sealed, so a page of history has an order it keeps.
        seq: integer('seq'),
        occurredAt: text('occurred_at').notNull(),
        actorType: text('actor_type').notNull(),
        // An id: a user, token, run token, connection or agent id, never a name or an email address.
        actorId: text('actor_id').notNull(),
        ip: text('ip'),
        userAgent: text('user_agent'),
        // No check: the catalogue of actions grows, and SQLite changes a check only by rebuilding the table.
        action: text('action').notNull(),
        subjectType: text('subject_type').notNull(),
        subjectId: text('subject_id').notNull(),
        projectId: text('project_id'),
        payload: text('payload').notNull().default('{}'),
        // Lowercase hex of the chain's previous hash, the row's own hash, and when it was sealed.
        prevHash: text('prev_hash'),
        hash: text('hash'),
        sealedAt: text('sealed_at')
    },
    (t) => [
        check('audit_event_actor_type_check', auditActorTypeCheck),
        check('audit_event_seal_check', auditEventSealCheck),
        check('audit_event_payload_json', sql`json_valid(payload)`),
        // What the types of Postgres refuse: a bad id, number or time here could never be put right.
        check('audit_event_id_uuid', storedUuid('id')),
        check('audit_event_project_id_uuid', sql`project_id IS NULL OR (${storedUuid('project_id')})`),
        check('audit_event_seq_integer', sql`seq IS NULL OR typeof(seq) = 'integer'`),
        check('audit_event_occurred_at_check', storedTime('occurred_at')),
        check('audit_event_sealed_at_check', sql`sealed_at IS NULL OR ${storedTime('sealed_at')}`),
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
