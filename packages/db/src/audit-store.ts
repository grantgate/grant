// SPDX-License-Identifier: Apache-2.0
// The audit log: one row per recorded action, written once and read newest first. The table's triggers make
// it append-only; this store only inserts and lists.

import type { OrgScope } from '@grantgate/core'
import { isUuid } from './config-store.ts'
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
    /**
     * The names of the people and things a page refers to, each fetched once however many rows name it; a
     * missing one is left out.
     */
    listAuditNames(scope: OrgScope, wanted: AuditNameQuery): Promise<AuditNameRow[]>
}

/** A kind of thing the log names, as `subject_type` and `actor_type` spell it. */
export type AuditNameKind =
    | 'user'
    | 'token'
    | 'connection'
    | 'project'
    | 'run'
    | 'release'
    | 'config_revision'
    | 'organization'

/** A name read for a page: a person, a token, a connection, a project (with its slug), a run, a release. */
export interface AuditNameRow {
    kind: AuditNameKind
    id: string
    name: string | null
    slug: string | null
}

/** The ids of each kind a page refers to. */
export type AuditNameQuery = Partial<Record<AuditNameKind, readonly string[]>>

export const AUDIT_NAME_KINDS = [
    'user',
    'token',
    'connection',
    'project',
    'run',
    'release',
    'config_revision',
    'organization'
] as const satisfies readonly AuditNameKind[]

/** The ids given for each kind, normalized: unique lower-case UUIDs only; kinds with none are left out. */
export function auditNameIds(wanted: AuditNameQuery): { kind: AuditNameKind; ids: string[] }[] {
    return AUDIT_NAME_KINDS.flatMap((kind) => {
        const ids = [...new Set((wanted[kind] ?? []).filter(isUuid).map((id) => id.toLowerCase()))]

        return ids.length > 0 ? [{ kind, ids }] : []
    })
}
