// SPDX-License-Identifier: Apache-2.0
// Port interfaces. Adapters live in apps/* and packages/db; core never imports them (09 §5.2).

import type { RunEventType, RunStatus } from '@grantgate/config-model'

export interface Clock {
    now(): Date
}

export interface IdGenerator {
    /** UUIDv7, so ids sort by creation time (D-21). */
    next(): string
}

// ── Runs ──────────────────────────────────────────────────────────────────────────────────────────────

/** Where a run lives at its provider (run.external_ref). */
export interface ExternalRunRef {
    id: string
    url?: string
    data?: Record<string, string | number>
}

export interface RunLink {
    label: string
    url: string
}

/** run.result (.plan/10 §9.1). */
export interface RunResult {
    conclusion?: string
    providerStatus?: string
    note?: string
    links?: RunLink[]
    error?: { code: string; message: string; hint?: string; providerStatus?: number }
}

/** Columns a transition may set along with the status. Undefined leaves a column as it is. */
export interface RunPatch {
    externalRef?: ExternalRunRef | null
    executorState?: Record<string, unknown> | null
    dispatchUncertain?: boolean
    callbackTokenHash?: string | null
    callbackTokenExpiresAt?: Date | null
    result?: RunResult | null
    startedAt?: Date | null
    finishedAt?: Date | null
    timeoutAt?: Date | null
    nextReconcileAt?: Date | null
}

export interface NewRunEvent {
    type: RunEventType
    fromStatus?: RunStatus | null
    toStatus?: RunStatus | null
    /** Redacted; never a secret or a token. */
    payload?: Record<string, unknown>
    /** `user:<id>`, `system`, `connection:<id>` or `run_token`. */
    actor: string
}

export interface RunTransition {
    id: string
    from: readonly RunStatus[]
    to: RunStatus
    now: Date
    /** Also require this version: the update loses if anyone wrote the run since it was read. */
    expectedVersion?: number
    patch?: RunPatch
    /** Written in the same atomic group, and only when this transition wins. */
    events?: readonly NewRunEvent[]
}

export interface RunDetail {
    id: string
    orgId: string
    number: number
    status: RunStatus
    actorId: string
    version: number
    externalRef: ExternalRunRef | null
    executorState: Record<string, unknown> | null
    dispatchUncertain: boolean
    callbackTokenHash: string | null
    callbackTokenExpiresAt: Date | null
    result: RunResult | null
    startedAt: Date | null
    finishedAt: Date | null
    timeoutAt: Date | null
    nextReconcileAt: Date | null
    updatedAt: Date
}

/** The part of the run store that the run engine uses (packages/db implements it). */
export interface RunRepository {
    getRunDetail(id: string): Promise<RunDetail | undefined>
    /** Conditional status change: true only for the caller whose update won. */
    transition(transition: RunTransition): Promise<boolean>
    /** False when the run does not exist. */
    appendRunEvent(runId: string, event: NewRunEvent, now: Date): Promise<boolean>
}

/** Run tokens (.plan/12 §9). auth implements it; core never sees how they are made. */
export interface RunTokens {
    /** A new token and the hash to store. */
    issue(): Promise<{ token: string; hash: string }>
    /** Constant-time check of a presented token against a stored hash. */
    verify(token: string, hash: string): Promise<boolean>
}
