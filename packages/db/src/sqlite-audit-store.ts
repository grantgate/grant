// SPDX-License-Identifier: Apache-2.0
// AuditStore on SQLite, shared by better-sqlite3 and D1. Nothing here may import Node APIs: the D1 entry
// bundles this file for Workers.

import type { OrgScope } from '@grantgate/core'
import { and, desc, eq, gte, lt, lte, or, type SQL, sql } from 'drizzle-orm'
import {
    type AuditEventQuery,
    type AuditEventRow,
    type AuditNameKind,
    type AuditNameQuery,
    type AuditNameRow,
    type AuditStore,
    auditNameIds,
    type NewAuditEvent
} from './audit-store.ts'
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

/** One name term: the kind's ids come as one JSON array parameter, expanded with `json_each`. */
function nameTerm(org: string, kind: AuditNameKind, ids: readonly string[]): SQL {
    const wanted = JSON.stringify(ids)
    const inWanted = (alias: string) => sql`${sql.raw(alias)}.id IN (SELECT value FROM json_each(${wanted}))`

    switch (kind) {
        case 'user':
            return sql`SELECT 'user' AS kind, u.id, u.name, NULL AS slug
                FROM auth_user AS u WHERE ${inWanted('u')}`
        case 'token':
            return sql`SELECT 'token' AS kind, t.id, t.name, NULL AS slug
                FROM api_token AS t WHERE t.org_id = ${org} AND ${inWanted('t')}`
        case 'connection':
            return sql`SELECT 'connection' AS kind, c.id, c.name, NULL AS slug
                FROM connection AS c WHERE c.org_id = ${org} AND ${inWanted('c')}`
        case 'project':
            return sql`SELECT 'project' AS kind, p.id, p.name, p.slug
                FROM project AS p WHERE p.org_id = ${org} AND ${inWanted('p')}`
        case 'run':
            return sql`SELECT 'run' AS kind, r.id, '#' || CAST(r.number AS TEXT) AS name, NULL AS slug
                FROM run AS r WHERE r.org_id = ${org} AND ${inWanted('r')}`
        case 'release':
            return sql`SELECT 'release' AS kind, r.id, r.tag AS name, NULL AS slug
                FROM release AS r WHERE r.org_id = ${org} AND ${inWanted('r')}`
        case 'config_revision':
            return sql`SELECT 'config_revision' AS kind, c.id,
                    CASE WHEN c.number IS NULL THEN NULL ELSE '#' || CAST(c.number AS TEXT) END AS name,
                    NULL AS slug
                FROM config_revision AS c WHERE c.org_id = ${org} AND ${inWanted('c')}`
        case 'organization':
            return sql`SELECT 'organization' AS kind, o.id, o.name, NULL AS slug
                FROM auth_organization AS o WHERE ${inWanted('o')}`
    }
}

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

        async listAuditNames(scope: OrgScope, wanted: AuditNameQuery): Promise<AuditNameRow[]> {
            const org = isUuid(scope.orgId) ? scope.orgId.toLowerCase() : null
            if (org === null) return []

            const kinds = auditNameIds(wanted)
            const rows: AuditNameRow[] = []
            // D1 allows at most five terms in a compound SELECT: five kinds, then the rest.
            for (let start = 0; start < kinds.length; start += 5) {
                const terms = kinds.slice(start, start + 5).map(({ kind, ids }) => nameTerm(org, kind, ids))
                rows.push(...(await db.all<AuditNameRow>(sql.join(terms, sql` UNION ALL `))))
            }

            return rows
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
