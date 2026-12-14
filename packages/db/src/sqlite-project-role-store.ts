// SPDX-License-Identifier: Apache-2.0
// ProjectRoleStore on SQLite, shared by better-sqlite3 and D1 (.plan/10 §5.2). Nothing here may import Node
// APIs: the D1 entry bundles this file for Workers.

import type { ProjectRole } from '@grantgate/config-model'
import type { OrgScope } from '@grantgate/core'
import { and, asc, eq, gt, isNull, or, sql } from 'drizzle-orm'
import { sameId } from './config-store.ts'
import type { ProjectRoleStore, ProjectRolesWrite } from './project-role-store.ts'
import { roleBinding } from './schema/sqlite.ts'
import { iso, type SqliteDb, type SqliteDriver } from './sqlite-store.ts'

export function createSqliteProjectRoleStore(driver: SqliteDriver): ProjectRoleStore {
    const { db } = driver
    const inForce = (scope: OrgScope, projectId: string, now: Date) =>
        and(
            eq(roleBinding.orgId, sameId(scope.orgId)),
            eq(roleBinding.projectId, sameId(projectId)),
            or(isNull(roleBinding.expiresAt), gt(roleBinding.expiresAt, iso(now)))
        )

    return {
        async projectRolesOf(scope, projectId, userId, now) {
            const rows = await db
                .select({ role: roleBinding.role })
                .from(roleBinding)
                .where(
                    and(
                        inForce(scope, projectId, now),
                        eq(roleBinding.subjectType, 'user'),
                        eq(roleBinding.subjectId, userId)
                    )
                )
                .orderBy(asc(roleBinding.role))

            return rows.map((row) => row.role as ProjectRole)
        },

        async listProjectRoles(scope, projectId, now) {
            const rows = await db
                .select()
                .from(roleBinding)
                .where(and(inForce(scope, projectId, now), eq(roleBinding.subjectType, 'user')))
                .orderBy(asc(roleBinding.subjectId), asc(roleBinding.role))

            return rows.map((row) => ({
                userId: row.subjectId,
                role: row.role as ProjectRole,
                expiresAt: row.expiresAt === null ? null : new Date(row.expiresAt),
                createdBy: row.createdBy,
                createdAt: new Date(row.createdAt)
            }))
        },

        async setProjectRoles(scope: OrgScope, write: ProjectRolesWrite) {
            const orgId = sameId(scope.orgId)
            const projectId = sameId(write.projectId)

            await driver.atomic([
                (tx) =>
                    tx.run(sql`
                        DELETE FROM role_binding
                        WHERE org_id = ${orgId} AND project_id = ${projectId}
                          AND subject_type = 'user' AND subject_id = ${write.userId}`),
                ...write.roles.map(
                    (role, index) => (tx: SqliteDb) =>
                        tx.run(sql`
                            INSERT INTO role_binding (id, org_id, project_id, subject_type, subject_id, role, expires_at,
                                                      created_by, created_at)
                            VALUES (${write.ids[index]}, ${orgId}, ${projectId}, 'user', ${write.userId}, ${role},
                                    ${write.expiresAt ? iso(write.expiresAt) : null}, ${write.by}, ${iso(write.now)})`)
                )
            ])
        }
    }
}
