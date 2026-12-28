// SPDX-License-Identifier: Apache-2.0
// AuditStore on Postgres. Ids are uuid columns: an organization or project id that is not one finds nothing,
// as on SQLite and D1.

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

/** One name term: the kind's ids come as one JSON array parameter expanded with `jsonb_array_elements_text`. */
function nameTerm(org: string, kind: AuditNameKind, ids: readonly string[]): SQL {
    const wanted = sql`(SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`

    switch (kind) {
        case 'user':
            return sql`SELECT 'user' AS kind, u.id, u.name, NULL::text AS slug
                FROM auth_user AS u WHERE u.id IN ${wanted}`
        case 'token':
            return sql`SELECT 'token' AS kind, t.id, t.name, NULL::text AS slug
                FROM api_token AS t WHERE t.org_id = ${org}::uuid AND t.id IN ${wanted}`
        case 'connection':
            return sql`SELECT 'connection' AS kind, c.id, c.name, NULL::text AS slug
                FROM connection AS c WHERE c.org_id = ${org}::uuid AND c.id IN ${wanted}`
        case 'project':
            return sql`SELECT 'project' AS kind, p.id, p.name, p.slug
                FROM project AS p WHERE p.org_id = ${org}::uuid AND p.id IN ${wanted}`
        case 'run':
            return sql`SELECT 'run' AS kind, r.id, '#' || CAST(r.number AS TEXT) AS name, NULL::text AS slug
                FROM run AS r WHERE r.org_id = ${org}::uuid AND r.id IN ${wanted}`
        case 'release':
            return sql`SELECT 'release' AS kind, r.id, r.tag AS name, NULL::text AS slug
                FROM release AS r WHERE r.org_id = ${org}::uuid AND r.id IN ${wanted}`
        case 'config_revision':
            return sql`SELECT 'config_revision' AS kind, c.id,
                    CASE WHEN c.number IS NULL THEN NULL ELSE '#' || CAST(c.number AS TEXT) END AS name,
                    NULL::text AS slug
                FROM config_revision AS c WHERE c.org_id = ${org}::uuid AND c.id IN ${wanted}`
        case 'organization':
            return sql`SELECT 'organization' AS kind, o.id, o.name, NULL::text AS slug
                FROM auth_organization AS o WHERE o.id IN ${wanted}`
    }
}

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

        async listAuditNames(scope: OrgScope, wanted: AuditNameQuery): Promise<AuditNameRow[]> {
            const org = isUuid(scope.orgId) ? scope.orgId.toLowerCase() : null
            if (org === null) return []

            const kinds = auditNameIds(wanted)
            const rows: AuditNameRow[] = []
            // At most five terms in a compound SELECT, as D1 allows; Postgres takes the same two queries.
            for (let start = 0; start < kinds.length; start += 5) {
                const terms = kinds.slice(start, start + 5).map(({ kind, ids }) => nameTerm(org, kind, ids))
                const result = await db.execute<AuditNameRow>(sql.join(terms, sql` UNION ALL `))
                rows.push(...result.rows)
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
