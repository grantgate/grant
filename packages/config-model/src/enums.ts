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

export const RELEASE_STATUSES = ['building', 'ready', 'failed', 'superseded', 'withdrawn'] as const
export type ReleaseStatus = (typeof RELEASE_STATUSES)[number]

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
