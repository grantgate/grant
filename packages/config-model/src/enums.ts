// SPDX-License-Identifier: Apache-2.0
// Canonical enums shared by every layer. Source of truth: .plan/01 §19.2. Change them there first.

export const RUN_STATUSES = [
    'created',
    'awaiting_approval',
    'blocked',
    'rejected',
    'expired',
    'queued',
    'cancelled',
    'dispatch_failed',
    'running',
    'succeeded',
    'failed',
    'timed_out'
] as const
export type RunStatus = (typeof RUN_STATUSES)[number]

/** A run holds its lock while it is in one of these (D-10.4). */
export const LOCK_HOLDING_STATUSES = [
    'created',
    'awaiting_approval',
    'blocked',
    'queued',
    'running'
] as const satisfies readonly RunStatus[]

/** Runs that have not started: a release that changes or fails under them expires them (.plan/10 §14). */
export const UNSTARTED_RUN_STATUSES = [
    'created',
    'awaiting_approval',
    'blocked'
] as const satisfies readonly RunStatus[]

/** A person may cancel a run in one of these: `queued` only while it has certainly not been sent. */
export const CANCELLABLE_RUN_STATUSES = [
    'awaiting_approval',
    'blocked',
    'queued'
] as const satisfies readonly RunStatus[]

/** Why a person cancelled a run (10 `cancel_reason`): they had asked for it, or were allowed to cancel it. */
export const CANCEL_REASONS = ['requester', 'admin'] as const
export type CancelReason = (typeof CANCEL_REASONS)[number]

/** What is said of a run with no start time: it never ran, it has not yet, or Grant does not know. */
export const RUN_UNSTARTED = ['never', 'not_yet', 'not_known'] as const
export type RunUnstarted = (typeof RUN_UNSTARTED)[number]

/** Where a run is asked from. */
export const RUN_SOURCES = ['web', 'chat', 'api', 'agent'] as const
export type RunSource = (typeof RUN_SOURCES)[number]

/** Terminal statuses; `timed_out` still accepts a late result (D-10.6). */
export const TERMINAL_RUN_STATUSES = [
    'rejected',
    'expired',
    'cancelled',
    'dispatch_failed',
    'succeeded',
    'failed',
    'timed_out'
] as const satisfies readonly RunStatus[]

/** What a run_event records (.plan/10 §9.2). */
export const RUN_EVENT_TYPES = [
    'status_changed',
    'dispatch_attempt',
    'dispatch_result',
    'provider_update',
    'callback_event',
    'approval',
    'checklist_item',
    'note',
    'link',
    'card_updated',
    'late_update',
    'error'
] as const
export type RunEventType = (typeof RUN_EVENT_TYPES)[number]

/**
 * What the audit log records: the things people do, never a machine's own step. An action is added here when
 * something writes it; the catalogue grows without a schema change.
 */
export const AUDIT_ACTIONS = [
    'setup.completed',
    'project.created',
    'project.renamed',
    'project.archived',
    'project.restored',
    'config.revision.submitted',
    'config.revision.approved',
    'config.revision.changes_requested',
    'config.revision.published',
    'config.revision.withdrawn',
    'config.revision.discarded',
    'config.revision.restored',
    'project.role.changed',
    'org.member.invited',
    'org.member.invitation_withdrawn',
    'org.member.joined',
    'org.member.removed',
    'org.member.role_changed',
    'connection.created',
    'connection.updated',
    'connection.limited',
    'connection.deleted',
    'secret.written',
    'secret.deleted',
    'channel.tested',
    'token.created',
    'token.revoked',
    'legacy_shim.settings_saved',
    'legacy_shim.secret_written',
    'run.started',
    'run.warning_acknowledged',
    'run.approved',
    'run.rejected',
    'run.cancelled',
    'run.finished',
    'release.announced',
    'release.reannounced'
] as const
export type AuditAction = (typeof AUDIT_ACTIONS)[number]

export const RELEASE_STATUSES = ['building', 'ready', 'failed', 'superseded', 'withdrawn'] as const
export type ReleaseStatus = (typeof RELEASE_STATUSES)[number]

/** What an announce may say about its build (03 §7.7): the other statuses are Grant's own to give. */
export const ANNOUNCE_STATUSES = ['building', 'ready', 'failed'] as const satisfies readonly ReleaseStatus[]
export type AnnounceStatus = (typeof ANNOUNCE_STATUSES)[number]

/** What a release_event records (.plan/10 §8.2). */
export const RELEASE_EVENT_TYPES = [
    'announced',
    'reannounced',
    'enriched',
    'failed',
    'superseded',
    /**
     * A release that had been superseded is back: the release that superseded it left ready. It is ready
     * again, or building when its own rebuild has not finished; the payload's `status` says which.
     */
    'restored',
    'withdrawn',
    'fields_updated',
    /** A deploy result that was reported for the release when it had no run it could belong to. */
    'external_result'
] as const
export type ReleaseEventType = (typeof RELEASE_EVENT_TYPES)[number]

export const LOCK_SCOPES = ['release', 'release_environment', 'environment', 'none'] as const
export type LockScope = (typeof LOCK_SCOPES)[number]

export const RERUN_POLICIES = ['after_failure', 'never_after_success', 'always'] as const
export type RerunPolicy = (typeof RERUN_POLICIES)[number]

export const RESULT_MODES = ['provider_status', 'callback', 'manual', 'fire_and_forget'] as const
export type ResultMode = (typeof RESULT_MODES)[number]

export const CONFIRM_LEVELS = ['none', 'dialog', 'typed'] as const
export type ConfirmLevel = (typeof CONFIRM_LEVELS)[number]

export const ACTION_STYLES = ['primary', 'default', 'danger'] as const
export type ActionStyle = (typeof ACTION_STYLES)[number]

export const EXECUTOR_KINDS = [
    'github.workflow_dispatch',
    'http.request',
    'manual.checklist',
    'grant.internal',
    'gitlab.pipeline',
    'jenkins.job',
    'argocd.sync',
    'eas.workflow',
    'vercel.deploy',
    'gitea.workflow_dispatch'
] as const
export type ExecutorKind = (typeof EXECUTOR_KINDS)[number]

export const NOTIFIER_KINDS = ['google_chat', 'slack', 'teams', 'discord', 'email', 'webhook'] as const
export type NotifierKind = (typeof NOTIFIER_KINDS)[number]

export const CARD_EVENTS = [
    'release.ready',
    'release.failed',
    'run.awaiting_approval',
    'run.started',
    'run.finished',
    'environment.frozen'
] as const
export type CardEvent = (typeof CARD_EVENTS)[number]

export const COLOR_TOKENS = [
    'gray',
    'red',
    'orange',
    'amber',
    'yellow',
    'green',
    'teal',
    'cyan',
    'blue',
    'indigo',
    'violet',
    'pink'
] as const
export type ColorToken = (typeof COLOR_TOKENS)[number]

export const GUARD_FREEZE = ['block', 'break_glass'] as const
export type GuardFreeze = (typeof GUARD_FREEZE)[number]

export const INPUT_TYPES = [
    'text',
    'textarea',
    'number',
    'boolean',
    'select',
    'multiselect',
    'release',
    'environment',
    'user',
    'datetime',
    'secret'
] as const
export type InputType = (typeof INPUT_TYPES)[number]

/** The input types a run can ask for in this version: publishing refuses the others (CFG-506). */
export const RUNNABLE_INPUT_TYPES: readonly InputType[] = [
    'text',
    'textarea',
    'number',
    'boolean',
    'select',
    'multiselect',
    'datetime'
]

export const RELEASE_SOURCE_KINDS = ['api', 'scm_tag', 'scm_release', 'ci_run', 'manual'] as const
export type ReleaseSourceKind = (typeof RELEASE_SOURCE_KINDS)[number]

export const SOURCE_KINDS = ['github', 'gitlab', 'gitea'] as const
export type SourceKind = (typeof SOURCE_KINDS)[number]

export const CARD_UPDATE_MODES = ['in_place', 'thread', 'new'] as const
export type CardUpdateMode = (typeof CARD_UPDATE_MODES)[number]

/** A connection's state (.plan/10 §6.1): new until it is tested, then as its last test found it. */
export const CONNECTION_STATUSES = ['pending', 'ok', 'degraded', 'error', 'disabled'] as const
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number]

export const CHANNEL_MODES = ['app', 'webhook'] as const
export type ChannelMode = (typeof CHANNEL_MODES)[number]

export const RULE_OUTCOMES = ['recommend', 'warn', 'disable', 'hide', 'requireApproval'] as const
export type RuleOutcome = (typeof RULE_OUTCOMES)[number]

/** Project roles appear in the config document (guards, approvers), so the document's package owns them. */
export const PROJECT_ROLES = ['project_admin', 'builder', 'deployer', 'approver', 'viewer'] as const
export type ProjectRole = (typeof PROJECT_ROLES)[number]

/**
 * Canonical permissions (.plan/12 §12.3). Here rather than in @grantgate/auth so core can name them too
 * (token scopes, 12 §7.3) without reaching auth; auth re-exports them.
 */
export const PERMISSIONS = [
    'org.manage',
    'org.connections.manage',
    'org.guardrails.manage',
    'project.create',
    'project.configure',
    'project.publish',
    'project.access.manage',
    'release.create',
    'action.run',
    'run.approve',
    'run.cancel',
    'run.takeover',
    'audit.read',
    'audit.export',
    'secret.write',
    'token.manage'
] as const
export type Permission = (typeof PERMISSIONS)[number]

/**
 * The scopes of a project CI token (`grant_ci_`, 12 §7.3); `release.create` alone by default. No route takes
 * `action.run` from a token yet, so a new token is not given it (issueCiToken in @grantgate/core).
 */
export const CI_TOKEN_SCOPES = ['release.create', 'action.run'] as const satisfies readonly Permission[]
export type CiTokenScope = (typeof CI_TOKEN_SCOPES)[number]
