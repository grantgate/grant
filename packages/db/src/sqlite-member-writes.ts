// SPDX-License-Identifier: Apache-2.0
// MemberWrites on SQLite and D1: each write is guarded as it is made, and writers take turns.

import { and, type Column, eq, exists, ne, not, notExists, or, type SQL, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { holdsOwner, type MemberWrites } from './member-writes.ts'
import { roleBinding } from './schema/sqlite.ts'
import { sqliteAuthSchema } from './schema/sqlite-auth.ts'
import { sqliteRoleInForce } from './sqlite-role-expiry.ts'
import { iso, type SqliteDriver, type Statement } from './sqlite-store.ts'

const isOwner = (role: Column) => sql`',' || replace(${role}, ' ', '') || ',' LIKE '%,owner,%'`

/** Whether the person is a member of the organization, as a condition of a write made with it. */
export const sqliteIsMember = (orgId: string, userId: string) => sql`EXISTS (SELECT 1 FROM auth_member
    WHERE organization_id = ${orgId} AND user_id = ${userId})`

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
     * taken was in force, and how many rows each of `rest` changed.
     */
    const takeRoles = async (where: SQL | undefined, now: Date, rest: Statement[]) => {
        const live = sqliteRoleInForce(roleBinding.expiresAt, sql`${iso(now)}`)
        const { rows, changes } = await driver.atomicTaking(
            (tx) =>
                tx
                    .delete(roleBinding)
                    .where(where)
                    .returning({ id: roleBinding.projectId, live: sql<number>`${live}` }),
            rest
        )
        const taken = (rows as Array<{ id: string; live: number }>).filter((row) => row.live)

        return { projectIds: [...new Set(taken.map(({ id }) => id))], changes }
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
            const { projectIds } = await takeRoles(left, now, [(tx) => tx.insert(member).values(row)])

            return { organizationId, userId, projectIds }
        },
        async remove(id, now) {
            const [found] = await db.select().from(member).where(eq(member.id, id))
            if (!found) return null

            const where = and(eq(member.id, id), leavesAnOwner())
            const theirs = sql`(${roleBinding.orgId}, ${roleBinding.subjectType}, ${roleBinding.subjectId}) IN (
                SELECT ${member.organizationId}, 'user', ${member.userId} FROM ${member} WHERE ${where})`
            // Their roles first, while the row that names them is there: both under one condition.
            const { projectIds, changes } = await takeRoles(theirs, now, [
                (tx) => tx.delete(member).where(where)
            ])

            if (changes[0] !== 1) return unwritten(id)

            return { organizationId: found.organizationId, userId: found.userId, projectIds }
        },
        async setRole(id, role) {
            // A role that holds owner takes no owner away.
            const where = and(eq(member.id, id), holdsOwner(role) ? undefined : leavesAnOwner())
            const [written] = await db.update(member).set({ role }).where(where).returning()

            return written ?? unwritten(id)
        }
    }
}
