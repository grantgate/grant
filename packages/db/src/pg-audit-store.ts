// SPDX-License-Identifier: Apache-2.0
// AuditStore on Postgres. Ids are uuid columns: an organization or project id that is not one finds nothing,
// as on SQLite and D1.

import { and, desc, eq, gte, lt, lte, or, sql } from 'drizzle-orm'
import type { AuditEventQuery, AuditEventRow, AuditStore, NewAuditEvent } from './audit-store.ts'
import { isUuid, sameId } from './config-store.ts'
import type { PgDb } from './pg-store.ts'
import { auditEvent } from './schema/pg.ts'
import type { AuditActorType } from './schema/shared.ts'

type Row = typeof auditEvent.$inferSelect

const toRow = (row: Row): AuditEventRow => ({
    id: row.id,
    orgId: row.orgId,
    occurredAt: row.occurredAt,
    actorType: row.actorType as AuditActorType,
    actorId: row.actorId,
    ip: row.ip,
    userAgent: row.userAgent,
    action: row.action,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    projectId: row.projectId,
    payload: row.payload as Record<string, unknown>
})

export function createPgAuditStore(db: PgDb): AuditStore {
    return {
        async recordAuditEvent(event: NewAuditEvent) {
            await db.execute(sql`INSERT INTO audit_event
                (id, org_id, occurred_at, actor_type, actor_id, ip, user_agent, action, subject_type,
                 subject_id, project_id, payload)
                VALUES (${event.id}, ${event.orgId}, ${event.occurredAt}, ${event.actorType},
                        ${event.actorId}, ${event.ip}, ${event.userAgent}, ${event.action},
                        ${event.subjectType}, ${event.subjectId}, ${event.projectId},
                        ${JSON.stringify(event.payload)}::jsonb)`)
        },

        async getAuditEvent(id: string) {
            if (!isUuid(id)) return undefined
            const rows = await db
                .select()
                .from(auditEvent)
                .where(eq(auditEvent.id, id.toLowerCase()))
                .limit(1)

            return rows[0] && toRow(rows[0])
        },

        async listAuditEvents({
            orgId,
            projectId,
            actorType,
            actorId,
            action,
            from,
            to,
            limit,
            after
        }: AuditEventQuery) {
            if (
                !isUuid(orgId) ||
                (projectId !== undefined && !isUuid(projectId)) ||
                (after !== undefined && !isUuid(after.id))
            ) {
                return []
            }

            const rows = await db
                .select()
                .from(auditEvent)
                .where(
                    and(
                        eq(auditEvent.orgId, orgId),
                        projectId === undefined ? undefined : eq(auditEvent.projectId, projectId),
                        actorType === undefined ? undefined : eq(auditEvent.actorType, actorType),
                        actorId === undefined ? undefined : eq(auditEvent.actorId, sameId(actorId)),
                        action === undefined ? undefined : eq(auditEvent.action, action),
                        from === undefined ? undefined : gte(auditEvent.occurredAt, from),
                        to === undefined ? undefined : lte(auditEvent.occurredAt, to),
                        after === undefined
                            ? undefined
                            : or(
                                  lt(auditEvent.occurredAt, after.occurredAt),
                                  and(
                                      eq(auditEvent.occurredAt, after.occurredAt),
                                      lt(auditEvent.id, after.id)
                                  )
                              )
                    )
                )
                .orderBy(desc(auditEvent.occurredAt), desc(auditEvent.id))
                .limit(limit)

            return rows.map(toRow)
        }
    }
}
