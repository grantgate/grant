// SPDX-License-Identifier: Apache-2.0
// MemberWrites on SQLite and D1: each write is guarded as it is made, and writers take turns.

import { and, type Column, eq, exists, ne, not, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { holdsOwner, type MemberWrites } from './member-writes.ts'
import { roleBinding } from './schema/sqlite.ts'
import { sqliteAuthSchema } from './schema/sqlite-auth.ts'
import type { SqliteDriver } from './sqlite-store.ts'

const isOwner = (role: Column) => sql`',' || replace(${role}, ' ', '') || ',' LIKE '%,owner,%'`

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

    return {
        async remove(id) {
            const where = and(eq(member.id, id), leavesAnOwner())
            // Their roles first, while the row that names them is there: both under one condition.
            const [, removed] = await driver.atomic([
                (tx) =>
                    tx.delete(roleBinding).where(sql`
                        (${roleBinding.orgId}, ${roleBinding.subjectType}, ${roleBinding.subjectId}) IN (
                            SELECT ${member.organizationId}, 'user', ${member.userId} FROM ${member}
                            WHERE ${where})`),
                (tx) => tx.delete(member).where(where)
            ])

            return removed === 1 ? 'removed' : unwritten(id)
        },
        async setRole(id, role) {
            // A role that holds owner takes no owner away.
            const where = and(eq(member.id, id), holdsOwner(role) ? undefined : leavesAnOwner())
            const [written] = await db.update(member).set({ role }).where(where).returning()

            return written ?? unwritten(id)
        }
    }
}
