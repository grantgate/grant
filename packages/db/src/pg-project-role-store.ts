// SPDX-License-Identifier: Apache-2.0
// ProjectRoleStore on Postgres (.plan/10 §5.2). Ids are uuid columns: anything else is not found, as on SQLite
// and D1.

import type { ProjectRole } from '@grantgate/config-model'
import type { OrgScope } from '@grantgate/core'
import { and, asc, eq, gt, isNull, or, sql } from 'drizzle-orm'
import { isUuid } from './config-store.ts'
import type { PgDb } from './pg-store.ts'
import type { ProjectRoleStore, ProjectRolesWrite } from './project-role-store.ts'
import { roleBinding } from './schema/pg.ts'

export function createPgProjectRoleStore(db: PgDb): ProjectRoleStore {
    const inForce = (scope: OrgScope, projectId: string, now: Date) =>
        and(
            eq(roleBinding.orgId, scope.orgId),
            eq(roleBinding.projectId, projectId),
            or(isNull(roleBinding.expiresAt), gt(roleBinding.expiresAt, now))
        )

    return {
        async projectRolesOf(scope, projectId, userId, now) {
            if (!isUuid(scope.orgId) || !isUuid(projectId)) {
                return []
            }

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
            if (!isUuid(scope.orgId) || !isUuid(projectId)) {
                return []
            }

            const rows = await db
                .select()
                .from(roleBinding)
                .where(and(inForce(scope, projectId, now), eq(roleBinding.subjectType, 'user')))
                .orderBy(asc(roleBinding.subjectId), asc(roleBinding.role))

            return rows.map((row) => ({
                userId: row.subjectId,
                role: row.role as ProjectRole,
                expiresAt: row.expiresAt,
                createdBy: row.createdBy,
                createdAt: row.createdAt
            }))
        },

        async setProjectRoles(scope: OrgScope, write: ProjectRolesWrite) {
            if (!isUuid(scope.orgId) || !isUuid(write.projectId)) {
                throw new Error('setProjectRoles needs the organization and project ids')
            }

            await db.transaction(async (tx) => {
                // Admission shares this row lock while it compares the bindings it evaluated. Lock even
                // when the user has no binding rows yet, so inserting their first role is serialized too.
                await tx.execute(sql`
                    SELECT id FROM project WHERE org_id = ${scope.orgId}::uuid AND id = ${write.projectId}::uuid
                    FOR UPDATE`)
                await tx
                    .delete(roleBinding)
                    .where(
                        and(
                            eq(roleBinding.orgId, scope.orgId),
                            eq(roleBinding.projectId, write.projectId),
                            eq(roleBinding.subjectType, 'user'),
                            eq(roleBinding.subjectId, write.userId)
                        )
                    )

                if (write.roles.length > 0) {
                    await tx.insert(roleBinding).values(
                        write.roles.map((role, index) => ({
                            id: write.ids[index] as string,
                            orgId: scope.orgId,
                            projectId: write.projectId,
                            subjectType: 'user',
                            subjectId: write.userId,
                            role,
                            expiresAt: write.expiresAt,
                            createdBy: write.by,
                            createdAt: write.now
                        }))
                    )
                }
            })
        }
    }
}
