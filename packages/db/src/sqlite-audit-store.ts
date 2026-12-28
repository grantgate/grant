// SPDX-License-Identifier: Apache-2.0
// AuditStore on SQLite, shared by better-sqlite3 and D1. Nothing here may import Node APIs: the D1 entry
// bundles this file for Workers.

import { and, desc, eq, gte, lt, lte, or, sql } from 'drizzle-orm'
import type { AuditEventQuery, AuditEventRow, AuditStore, NewAuditEvent } from './audit-store.ts'
import { isUuid, sameId } from './config-store.ts'
import type { AuditActorType } from './schema/shared.ts'
import { auditEvent } from './schema/sqlite.ts'
import { iso, type SqliteDriver } from './sqlite-store.ts'

type Row = typeof auditEvent.$inferSelect

const toRow = (row: Row): AuditEventRow => ({
    id: row.id,
    orgId: row.orgId,
    occurredAt: new Date(row.occurredAt),
    actorType: row.actorType as AuditActorType,
    actorId: row.actorId,
    ip: row.ip,
    userAgent: row.userAgent,
    action: row.action,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    projectId: row.projectId,
    payload: JSON.parse(row.payload) as Record<string, unknown>
})

export function createSqliteAuditStore(driver: SqliteDriver): AuditStore {
    const { db } = driver

    return {
        async recordAuditEvent(event: NewAuditEvent) {
            await driver.atomic([
                (db) =>
                    db.run(sql`INSERT INTO audit_event
                        (id, org_id, occurred_at, actor_type, actor_id, ip, user_agent, action, subject_type,
                         subject_id, project_id, payload)
                        VALUES (${event.id}, ${event.orgId}, ${iso(event.occurredAt)}, ${event.actorType},
                                ${event.actorId}, ${event.ip}, ${event.userAgent}, ${event.action},
                                ${event.subjectType}, ${event.subjectId}, ${event.projectId},
                                ${JSON.stringify(event.payload)})`)
            ])
        },

        async getAuditEvent(id: string) {
            if (!isUuid(id)) return undefined
            const [row] = await db
                .select()
                .from(auditEvent)
                .where(eq(auditEvent.id, sameId(id)))
                .limit(1)

            return row && toRow(row)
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
            const rows = await db
                .select()
                .from(auditEvent)
                .where(
                    and(
                        eq(auditEvent.orgId, sameId(orgId)),
                        projectId === undefined ? undefined : eq(auditEvent.projectId, sameId(projectId)),
                        actorType === undefined ? undefined : eq(auditEvent.actorType, actorType),
                        actorId === undefined ? undefined : eq(auditEvent.actorId, sameId(actorId)),
                        action === undefined ? undefined : eq(auditEvent.action, action),
                        from === undefined ? undefined : gte(auditEvent.occurredAt, iso(from)),
                        to === undefined ? undefined : lte(auditEvent.occurredAt, iso(to)),
                        after === undefined
                            ? undefined
                            : or(
                                  lt(auditEvent.occurredAt, iso(after.occurredAt)),
                                  and(
                                      eq(auditEvent.occurredAt, iso(after.occurredAt)),
                                      lt(auditEvent.id, sameId(after.id))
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
