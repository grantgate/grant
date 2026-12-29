// SPDX-License-Identifier: Apache-2.0
// ProjectRoleStore on Postgres (.plan/10 §5.2). Ids are uuid columns: anything else is not found, as on SQLite
// and D1.

import type { ProjectRole } from '@grantgate/config-model'
import type { OrgScope } from '@grantgate/core'
import { and, asc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm'
import { isUuid, sameId } from './config-store.ts'
import { holdPgMember } from './pg-member-writes.ts'
import { pgRoleExpiryMillis, pgRoleInForce } from './pg-role-expiry.ts'
import type { PgDb } from './pg-store.ts'
import {
    groupApprovalCandidates,
    type ProjectRoleStore,
    type ProjectRolesWrite,
    type ProjectRolesWriteResult
} from './project-role-store.ts'
import { project, roleBinding } from './schema/pg.ts'
import { authMember, authUser } from './schema/pg-auth.ts'

/**
 * The DELETE must see bindings committed while the write waited for the project row, or a revocation
 * leaves them in force. A default of repeatable read would hide them.
 */
const readCommitted = { isolationLevel: 'read committed' } as const

export function createPgProjectRoleStore(db: PgDb): ProjectRoleStore {
    const inForce = (scope: OrgScope, projectId: string, now: Date) =>
        and(
            eq(roleBinding.orgId, scope.orgId),
            eq(roleBinding.projectId, projectId),
            or(isNull(roleBinding.expiresAt), gt(roleBinding.expiresAt, now))
        )

    return {
        async listApprovalCandidates(scope, projectId, now, userId) {
            if (!isUuid(scope.orgId) || !isUuid(projectId) || (userId !== undefined && !isUuid(userId)))
                return []
            const rows = await db
                .select({
                    userId: authMember.userId,
                    orgRole: authMember.role,
                    verifiedEmail: sql<
                        string | null
                    >`CASE WHEN ${authUser.emailVerified} THEN ${authUser.email} END`,
                    projectRole: roleBinding.role,
                    expiresAt: pgRoleExpiryMillis(roleBinding.expiresAt)
                })
                .from(project)
                .innerJoin(authMember, eq(authMember.organizationId, project.orgId))
                .innerJoin(authUser, eq(authUser.id, authMember.userId))
                .leftJoin(
                    roleBinding,
                    and(
                        eq(roleBinding.orgId, project.orgId),
                        eq(roleBinding.projectId, project.id),
                        pgRoleInForce(roleBinding.expiresAt, sql`${now.toISOString()}::timestamptz`),
                        eq(roleBinding.subjectType, 'user'),
                        eq(roleBinding.subjectId, sql`${authMember.userId}::text`)
                    )
                )
                .where(
                    and(
                        eq(project.orgId, scope.orgId),
                        eq(project.id, projectId),
                        userId === undefined ? undefined : eq(authMember.userId, userId)
                    )
                )
                .orderBy(asc(authMember.userId), asc(roleBinding.role))
            return groupApprovalCandidates(rows)
        },

        async memberByVerifiedEmail({ orgId }, email) {
            if (!isUuid(orgId)) return undefined
            const [row] = await db
                .select({ userId: authMember.userId })
                .from(authMember)
                .innerJoin(authUser, eq(authUser.id, authMember.userId))
                .where(
                    and(
                        eq(authMember.organizationId, orgId),
                        eq(authUser.email, email.toLowerCase()),
                        eq(authUser.emailVerified, true)
                    )
                )
                .limit(1)

            return row?.userId
        },

        async memberByEmail({ orgId }, email) {
            if (!isUuid(orgId)) return undefined
            const [row] = await db
                .select({ userId: authUser.id, name: authUser.name, email: authUser.email })
                .from(authMember)
                .innerJoin(authUser, eq(authUser.id, authMember.userId))
                .where(and(eq(authMember.organizationId, orgId), eq(authUser.email, email.toLowerCase())))
                .limit(1)

            return row
        },

        async listProjectAccessPeople(ids) {
            const wanted = [...new Set(ids.filter(isUuid).map(sameId))]
            if (!wanted.length) return []

            return db
                .select({ userId: authUser.id, name: authUser.name, email: authUser.email })
                .from(authUser)
                .where(inArray(authUser.id, wanted))
        },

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

        async setProjectRoles(scope: OrgScope, write: ProjectRolesWrite): Promise<ProjectRolesWriteResult> {
            if (!isUuid(scope.orgId) || !isUuid(write.projectId)) {
                throw new Error('setProjectRoles needs the organization and project ids')
            }

            return db.transaction(async (tx) => {
                // Admission shares this row lock while it compares the bindings it evaluated. Lock even
                // when the user has no binding rows yet, so inserting their first role is serialized too.
                await tx.execute(sql`
                    SELECT id FROM project WHERE org_id = ${scope.orgId}::uuid AND id = ${write.projectId}::uuid
                    FOR UPDATE`)
                const theirs = and(
                    eq(roleBinding.orgId, scope.orgId),
                    eq(roleBinding.projectId, write.projectId),
                    eq(roleBinding.subjectType, 'user'),
                    eq(roleBinding.subjectId, write.userId)
                )
                // The project row is locked before the member's: see `holdPgMember`.
                const none: ProjectRolesWriteResult = { written: false, before: [], changed: false }
                if (write.onlyMember && write.roles.length > 0) {
                    if (!(await holdPgMember(tx, scope.orgId, write.userId))) return none
                }
                const until = write.stillAdminUntil
                if (until !== undefined) {
                    const [held] = await tx
                        .select({ id: roleBinding.id })
                        .from(roleBinding)
                        .where(
                            and(
                                theirs,
                                eq(roleBinding.role, 'project_admin'),
                                sql`${pgRoleExpiryMillis(roleBinding.expiresAt)} IS NOT DISTINCT FROM ${until?.getTime() ?? null}`
                            )
                        )
                    if (!held) return none
                }
                const held = await tx
                    .select({ role: roleBinding.role, expiresAt: roleBinding.expiresAt })
                    .from(roleBinding)
                    .where(
                        and(
                            theirs,
                            pgRoleInForce(roleBinding.expiresAt, sql`${write.now.toISOString()}::timestamptz`)
                        )
                    )
                    .orderBy(asc(roleBinding.role))
                // The project row is held, so what was just read is what the write replaces.
                if (write.onlyNew && write.roles.length > 0 && held.length > 0) return none
                await tx.delete(roleBinding).where(theirs)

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

                const before = held.map((row) => row.role as ProjectRole)
                const after = [...write.roles].sort()
                const end = write.expiresAt ? write.expiresAt.getTime() : null
                const changed =
                    before.length !== after.length ||
                    before.some((role, index) => role !== after[index]) ||
                    held.some((row) => (row.expiresAt ? row.expiresAt.getTime() : null) !== end)

                return { written: true, before, changed }
            }, readCommitted)
        }
    }
}
