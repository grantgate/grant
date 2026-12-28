// SPDX-License-Identifier: Apache-2.0
// MemberWrites on SQLite and D1: each write is guarded as it is made, and writers take turns.

import type { ProjectRole } from '@grantgate/config-model'
import { and, type Column, eq, exists, ne, not, notExists, or, type SQL, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { holdsOwner, type MemberProjectRoles, type MemberRow, type MemberWrites } from './member-writes.ts'
import { roleBinding } from './schema/sqlite.ts'
import { sqliteAuthSchema } from './schema/sqlite-auth.ts'
import { sqliteRoleInForce } from './sqlite-role-expiry.ts'
import { iso, type SqliteDriver, type Statement } from './sqlite-store.ts'

const isOwner = (role: Column) => sql`',' || replace(${role}, ' ', '') || ',' LIKE '%,owner,%'`

/** Whether the person is a member of the organization, as a condition of a write made with it. */
export const sqliteIsMember = (orgId: string, userId: string) => sql`EXISTS (SELECT 1 FROM auth_member
    WHERE organization_id = ${orgId} AND user_id = ${userId})`

/** The projects of the bindings in force among `rows`, each with every role it held there. */
const projectRoles = (rows: Array<{ projectId: string; role: string; live: number }>) => {
    const projects = new Map<string, ProjectRole[]>()

    for (const { projectId, role, live } of rows) {
        if (!live) continue
        const roles = projects.get(projectId) ?? []
        roles.push(role as ProjectRole)
        projects.set(projectId, roles)
    }

    return [...projects].map(([projectId, roles]): MemberProjectRoles => ({ projectId, roles: roles.sort() }))
}

export function createSqliteMemberWrites(driver: SqliteDriver): MemberWrites {
    const { db } = driver
    const member = sqliteAuthSchema.auth_member
    const other = alias(member, 'other_member')
    /** The row is no owner's, or its organization has another. */
    const leavesAnOwner = () =>
        or(
            not(isOwner(member.role)),
            exists(
                db
                    .select({ one: sql`1` })
                    .from(other)
                    .where(
                        and(
                            eq(other.organizationId, member.organizationId),
                            ne(other.id, member.id),
                            isOwner(other.role)
                        )
                    )
            )
        )
    /** Why nothing was written. */
    const unwritten = async (id: string) => {
        const found = await db.select({ id: member.id }).from(member).where(eq(member.id, id))

        return found.length ? ('last_owner' as const) : null
    }

    /**
     * Takes away the bindings `where` names and does `rest`, all or nothing: the projects where a role so
     * taken was in force, with the roles they held there.
     */
    const takeRoles = async (where: SQL | undefined, now: Date, rest: Statement[]) => {
        const live = sqliteRoleInForce(roleBinding.expiresAt, sql`${iso(now)}`)
        const { rows } = await driver.atomicTaking(
            (tx) =>
                tx
                    .delete(roleBinding)
                    .where(where)
                    .returning({
                        projectId: roleBinding.projectId,
                        role: roleBinding.role,
                        live: sql<number>`${live}`
                    }),
            rest
        )

        return projectRoles(rows as Array<{ projectId: string; role: string; live: number }>)
    }

    return {
        async add(row, now) {
            const { organizationId, userId } = row
            const here = and(eq(member.organizationId, organizationId), eq(member.userId, userId))
            // Nothing of a person who is a member is touched: the insert then fails on their row.
            const left = and(
                eq(roleBinding.orgId, organizationId),
                eq(roleBinding.subjectType, 'user'),
                eq(roleBinding.subjectId, userId),
                notExists(db.select({ one: sql`1` }).from(member).where(here))
            )
            const projects = await takeRoles(left, now, [(tx) => tx.insert(member).values(row)])

            return { organizationId, userId, projects }
        },
        async remove(id, now) {
            const where = and(eq(member.id, id), leavesAnOwner())
            const theirs = sql`(${roleBinding.orgId}, ${roleBinding.subjectType}, ${roleBinding.subjectId}) IN (
                SELECT ${member.organizationId}, 'user', ${member.userId} FROM ${member} WHERE ${where})`
            const live = sqliteRoleInForce(roleBinding.expiresAt, sql`${iso(now)}`)
            // Their roles first, while the row that names them is there: both under one condition, in one step.
            const [bindings, gone] = await driver.atomicRows([
                (tx) =>
                    tx
                        .delete(roleBinding)
                        .where(theirs)
                        .returning({
                            projectId: roleBinding.projectId,
                            role: roleBinding.role,
                            live: sql<number>`${live}`
                        }),
                (tx) =>
                    tx.delete(member).where(where).returning({
                        organizationId: member.organizationId,
                        userId: member.userId,
                        role: member.role
                    })
            ])
            const [removed] = gone as Array<{ organizationId: string; userId: string; role: string }>

            if (!removed) return unwritten(id)

            return {
                organizationId: removed.organizationId,
                userId: removed.userId,
                role: removed.role,
                projects: projectRoles(bindings as Array<{ projectId: string; role: string; live: number }>)
            }
        },
        async setRole(id, role) {
            // A role that holds owner takes no owner away.
            const where = and(eq(member.id, id), holdsOwner(role) ? undefined : leavesAnOwner())
            // What was held is read in the same step as the write, so another write cannot pass between them.
            const [held, written] = await driver.atomicRows([
                (tx) => tx.select({ role: member.role }).from(member).where(eq(member.id, id)),
                (tx) => tx.update(member).set({ role }).where(where).returning()
            ])
            const before = (held as Array<{ role: string }>)[0]?.role ?? null
            const [row] = written as MemberRow[]

            if (!row) return before === null ? null : 'last_owner'
            if (before === null) return null

            return { member: row, before, changed: before !== role }
        }
    }
}
