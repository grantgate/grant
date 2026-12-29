// SPDX-License-Identifier: Apache-2.0
// ProjectRoleStore on SQLite, shared by better-sqlite3 and D1 (.plan/10 §5.2). Nothing here may import Node
// APIs: the D1 entry bundles this file for Workers.

import type { ProjectRole } from '@grantgate/config-model'
import type { OrgScope } from '@grantgate/core'
import { and, asc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm'
import { isUuid, sameId } from './config-store.ts'
import {
    groupApprovalCandidates,
    type ProjectAccessPerson,
    type ProjectRoleStore,
    type ProjectRolesWrite,
    type ProjectRolesWriteResult
} from './project-role-store.ts'
import { project, roleBinding } from './schema/sqlite.ts'
import { authMember, authUser } from './schema/sqlite-auth.ts'
import { sqliteIsMember } from './sqlite-member-writes.ts'
import { sqliteRoleInForce } from './sqlite-role-expiry.ts'
import { iso, type SqliteDb, type SqliteDriver } from './sqlite-store.ts'

/** D1 takes 100 bound values in a query. */
const MAX_BOUND_IDS = 90

export function createSqliteProjectRoleStore(driver: SqliteDriver): ProjectRoleStore {
    const { db } = driver
    const inForce = (scope: OrgScope, projectId: string, now: Date) =>
        and(
            eq(roleBinding.orgId, sameId(scope.orgId)),
            eq(roleBinding.projectId, sameId(projectId)),
            or(isNull(roleBinding.expiresAt), gt(roleBinding.expiresAt, iso(now)))
        )

    return {
        async listApprovalCandidates({ orgId }, projectId, now, userId) {
            if (!isUuid(orgId) || !isUuid(projectId)) return []
            // Run reads carry stored scope. A case-distinct ID must never resolve to another tenant.
            const rows = await db
                .select({
                    userId: authMember.userId,
                    orgRole: authMember.role,
                    verifiedEmail: sql<
                        string | null
                    >`CASE WHEN ${authUser.emailVerified} = 1 THEN ${authUser.email} END`,
                    projectRole: roleBinding.role,
                    expiresAt: roleBinding.expiresAt
                })
                .from(project)
                .innerJoin(authMember, eq(authMember.organizationId, project.orgId))
                .innerJoin(authUser, eq(authUser.id, authMember.userId))
                .leftJoin(
                    roleBinding,
                    and(
                        eq(roleBinding.orgId, project.orgId),
                        eq(roleBinding.projectId, project.id),
                        sqliteRoleInForce(roleBinding.expiresAt, sql`${iso(now)}`),
                        eq(roleBinding.subjectType, 'user'),
                        eq(roleBinding.subjectId, authMember.userId)
                    )
                )
                .where(
                    and(
                        eq(project.orgId, orgId),
                        eq(project.id, projectId),
                        userId === undefined ? undefined : eq(authMember.userId, userId)
                    )
                )
                .orderBy(asc(authMember.userId), asc(roleBinding.role))
            return groupApprovalCandidates(rows)
        },

        async memberByVerifiedEmail({ orgId }, email) {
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
                .where(
                    and(eq(authMember.organizationId, sameId(orgId)), eq(authUser.email, email.toLowerCase()))
                )
                .limit(1)

            return row
        },

        async listProjectAccessPeople(ids) {
            const wanted = [...new Set(ids.filter(isUuid).map(sameId))]
            const people: ProjectAccessPerson[] = []
            for (let from = 0; from < wanted.length; from += MAX_BOUND_IDS) {
                people.push(
                    ...(await db
                        .select({ userId: authUser.id, name: authUser.name, email: authUser.email })
                        .from(authUser)
                        .where(inArray(authUser.id, wanted.slice(from, from + MAX_BOUND_IDS))))
                )
            }

            return people
        },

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

        async setProjectRoles(scope: OrgScope, write: ProjectRolesWrite): Promise<ProjectRolesWriteResult> {
            const orgId = sameId(scope.orgId)
            const projectId = sameId(write.projectId)

            const theirs = sql`org_id = ${orgId} AND project_id = ${projectId}
                AND subject_type = 'user' AND subject_id = ${write.userId}`
            const until = write.stillAdminUntil
            const admin = write.roles.indexOf('project_admin')
            // The admin binding that was judged, which the statements below leave to the last one.
            const judged = sql`role = 'project_admin' AND expires_at IS ${until ? iso(until) : null}`
            const asJudged =
                until === undefined
                    ? sql`1 = 1`
                    : sql`EXISTS (SELECT 1 FROM role_binding WHERE ${theirs} AND ${judged})`
            const onlyMember = write.onlyMember === true && write.roles.length > 0
            const member = onlyMember ? sqliteIsMember(orgId, write.userId) : sql`1 = 1`
            const onlyNew = write.onlyNew === true && write.roles.length > 0
            // Judged by every statement, so the rows this write makes are not counted as what was held.
            const nothingHeld = onlyNew
                ? sql`NOT EXISTS (SELECT 1 FROM role_binding WHERE ${theirs}
                    AND (expires_at IS NULL OR expires_at > ${iso(write.now)})
                    AND id NOT IN (${sql.join(
                        write.ids.map((id) => sql`${id}`),
                        sql`, `
                    )}))`
                : sql`1 = 1`
            const allowed = sql`${member} AND ${nothingHeld}`
            const held = sql`${asJudged} AND ${allowed}`
            const others = until === undefined ? held : sql`role <> 'project_admin' AND ${held}`
            const insert = (role: string, index: number) => (tx: SqliteDb) =>
                tx.run(sql`
                    INSERT INTO role_binding (id, org_id, project_id, subject_type, subject_id, role, expires_at,
                                              created_by, created_at)
                    SELECT ${write.ids[index]}, ${orgId}, ${projectId}, 'user', ${write.userId}, ${role},
                           ${write.expiresAt ? iso(write.expiresAt) : null}, ${write.by}, ${iso(write.now)}
                    WHERE ${held}`)
            /** With a binding to keep to, its own row is the last written: until then `held` is true. */
            const last = (tx: SqliteDb) =>
                admin < 0
                    ? tx.run(sql`DELETE FROM role_binding WHERE ${theirs} AND ${judged} AND ${allowed}`)
                    : tx.run(sql`
                        UPDATE role_binding SET id = ${write.ids[admin]},
                            expires_at = ${write.expiresAt ? iso(write.expiresAt) : null},
                            created_by = ${write.by}, created_at = ${iso(write.now)}
                        WHERE ${theirs} AND ${judged} AND ${allowed}`)
            const { rows, changes } = await driver.atomicTaking(
                (tx) =>
                    tx
                        .select({ role: roleBinding.role, expiresAt: roleBinding.expiresAt })
                        .from(roleBinding)
                        .where(
                            and(
                                inForce(scope, write.projectId, write.now),
                                eq(roleBinding.subjectType, 'user'),
                                eq(roleBinding.subjectId, write.userId)
                            )
                        )
                        .orderBy(asc(roleBinding.role)),
                [
                    (tx) => tx.run(sql`DELETE FROM role_binding WHERE ${theirs} AND ${others}`),
                    ...write.roles.flatMap((role, index) =>
                        until !== undefined && index === admin ? [] : [insert(role, index)]
                    ),
                    ...(until === undefined ? [] : [last])
                ]
            )

            // Where there is a condition, the last statement writes a row only if it held.
            const written = (until === undefined && !onlyMember && !onlyNew) || changes.at(-1) === 1
            const heldRows = rows as { role: string; expiresAt: string | null }[]
            const before = heldRows.map((row) => row.role as ProjectRole)
            const after = [...write.roles].sort()
            const end = write.expiresAt ? iso(write.expiresAt) : null
            const changed =
                written &&
                (before.length !== after.length ||
                    before.some((role, index) => role !== after[index]) ||
                    heldRows.some((row) => row.expiresAt !== end))

            return { written, before, changed }
        }
    }
}
