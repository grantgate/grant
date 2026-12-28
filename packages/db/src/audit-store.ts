// SPDX-License-Identifier: Apache-2.0
// The audit log: one row per recorded action, written once and read newest first. The table's triggers make
// it append-only; this store only inserts and lists.

import type { AuditActorType } from './schema/shared.ts'

/** One recorded action, as it is read: the seal (sequence, hashes, seal time) is not part of it. */
export interface AuditEventRow {
    id: string
    orgId: string
    occurredAt: Date
    actorType: AuditActorType
    /** An id: a person, token, run token, connection or agent id, never a name or an address. */
    actorId: string
    ip: string | null
    userAgent: string | null
    action: string
    subjectType: string
    subjectId: string
    /** No foreign key: the row outlives a project deleted since. */
    projectId: string | null
    /** What tells the story of the action; never a secret, a token, an invitation address or an email. */
    payload: Record<string, unknown>
}

/** What recording one action writes. The id and time come from the caller's Clock and IdGenerator. */
export interface NewAuditEvent {
    id: string
    orgId: string
    occurredAt: Date
    actorType: AuditActorType
    actorId: string
    ip: string | null
    userAgent: string | null
    action: string
    subjectType: string
    subjectId: string
    projectId: string | null
    payload: Record<string, unknown>
}

export interface AuditEventQuery {
    /** Always: every read is of one organization. */
    orgId: string
    projectId?: string
    /** The kind of actor: with or without `actorId`. */
    actorType?: AuditActorType
    actorId?: string
    action?: string
    /** Inclusive; rows at or after it. */
    from?: Date
    /** Inclusive; rows at or before it. */
    to?: Date
    limit: number
    /** The last row of the page before: its time, then its id where times agree. */
    after?: { occurredAt: Date; id: string }
}

export interface AuditStore {
    recordAuditEvent(event: NewAuditEvent): Promise<void>
    /** Newest first: `(occurred_at, id)` descending, at most `limit`. */
    listAuditEvents(query: AuditEventQuery): Promise<AuditEventRow[]>
    /** One event by its id: how a recorder asks whether a derived id is already recorded. */
    getAuditEvent(id: string): Promise<AuditEventRow | undefined>
}
