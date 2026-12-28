// SPDX-License-Identifier: Apache-2.0
// MemberWrites on Postgres: the organization's row is locked first, so one of its members is changed at a time
// and the count of owners sees what the change before it left. `db` may be a transaction the caller holds
// open, which has to be read committed: each statement must see what was written before the locks were held.

import type { ProjectRole } from '@grantgate/config-model'
import { and, type Column, eq, exists, ne, not, notExists, or, type SQL, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { isUuid } from './config-store.ts'
import { holdsOwner, type MemberProjectRoles, type MemberRow, type MemberWrites } from './member-writes.ts'
import { pgRoleInForce } from './pg-role-expiry.ts'
import type { PgDb, Tx } from './pg-store.ts'
import { roleBinding } from './schema/pg.ts'
import { pgAuthSchema } from './schema/pg-auth.ts'

const isOwner = (role: Column) => sql`',' || replace(${role}, ' ', '') || ',' LIKE '%,owner,%'`

/**
 * Whether the person is a member of the organization, holding their row until `tx` ends: a removal takes it
 * first, so either it is gone here, or what `tx` then writes for them goes with it. Lock it before writing
 * anything a removal deletes; a removal holds no project row.
 */
export async function holdPgMember(tx: Tx, orgId: string, userId: string) {
    if (!isUuid(orgId) || !isUuid(userId)) return false

    const member = pgAuthSchema.auth_member
    const [there] = await tx
        .select({ id: member.id })
        .from(member)
        .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
        .for('share')

    return there !== undefined
}

/** The projects of the bindings in force among `gone`, each with every role it held there. */
const projectRoles = (gone: Array<{ projectId: string; role: string; live: boolean }>) => {
    const projects = new Map<string, ProjectRole[]>()

    for (const { projectId, role, live } of gone) {
        if (!live) continue
        const roles = projects.get(projectId) ?? []
        roles.push(role as ProjectRole)
        projects.set(projectId, roles)
    }

    return [...projects].map(([projectId, roles]): MemberProjectRoles => ({ projectId, roles: roles.sort() }))
}

export function createPgMemberWrites(db: PgDb): MemberWrites {
    const member = pgAuthSchema.auth_member
    const organization = pgAuthSchema.auth_organization
    const other = alias(member, 'other_member')
    /** The row is no owner's, or its organization has another. */
    const leavesAnOwner = (tx: Tx) =>
        or(
            not(isOwner(member.role)),
            exists(
                tx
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
    const change = (id: string, write: (tx: Tx) => Promise<MemberRow[]>) =>
        // Read committed, whatever the database's default: the count must be read after the lock is held.
        db.transaction(
            async (tx) => {
                const byId = eq(member.id, id)
                const [found] = await tx.select({ of: member.organizationId }).from(member).where(byId)
                if (!found) return null

                // No key update: rows that refer to the organization can still be added meanwhile.
                await tx
                    .select({ id: organization.id })
                    .from(organization)
                    .where(eq(organization.id, found.of))
                    .for('no key update')
                const [written] = await write(tx)
                if (written) return written

                const [there] = await tx.select({ id: member.id }).from(member).where(byId)

                return there ? ('last_owner' as const) : null
            },
            { isolationLevel: 'read committed' }
        )

    /** Deletes their bindings in the organization's projects where `only` holds: the projects of those in force. */
    async function takeRoles(tx: Tx, orgId: string, userId: string, now: Date, only?: SQL) {
        const gone = await tx
            .delete(roleBinding)
            .where(
                and(
                    eq(roleBinding.orgId, orgId),
                    eq(roleBinding.subjectType, 'user'),
                    eq(roleBinding.subjectId, userId),
                    only
                )
            )
            .returning({
                projectId: roleBinding.projectId,
                role: roleBinding.role,
                live: sql<boolean>`${pgRoleInForce(roleBinding.expiresAt, sql`${now.toISOString()}::timestamptz`)}`
            })

        return projectRoles(gone)
    }

    return {
        add: (row, now) =>
            db.transaction(
                async (tx) => {
                    const { organizationId, userId } = row
                    const here = and(eq(member.organizationId, organizationId), eq(member.userId, userId))
                    // Nothing of a person who is a member is touched: the insert then fails on their row.
                    const stranger = notExists(tx.select({ one: sql`1` }).from(member).where(here))
                    const projects = await takeRoles(tx, organizationId, userId, now, stranger)
                    await tx.insert(member).values(row)

                    return { organizationId, userId, projects }
                },
                { isolationLevel: 'read committed' }
            ),
        async remove(id, now) {
            let projects: MemberProjectRoles[] = []
            const removed = await change(id, async (tx) => {
                const gone = await tx
                    .delete(member)
                    .where(and(eq(member.id, id), leavesAnOwner(tx)))
                    .returning()
                for (const { organizationId, userId } of gone) {
                    // A grant holds the member row while it writes, so this statement, made once the row is
                    // ours, sees what such a grant wrote.
                    projects = await takeRoles(tx, organizationId, userId, now)
                }
                return gone
            })
            if (!removed || removed === 'last_owner') return removed

            return {
                organizationId: removed.organizationId,
                userId: removed.userId,
                role: removed.role,
                projects
            }
        },
        async setRole(id, role) {
            let before: string | null = null
            const written = await change(id, async (tx) => {
                // Read after the organization is held, so no write can pass between the read and the write.
                const [held] = await tx.select({ role: member.role }).from(member).where(eq(member.id, id))
                before = held?.role ?? null

                return (
                    tx
                        .update(member)
                        .set({ role })
                        // A role that holds owner takes no owner away.
                        .where(and(eq(member.id, id), holdsOwner(role) ? undefined : leavesAnOwner(tx)))
                        .returning()
                )
            })
            if (!written || written === 'last_owner') return written
            if (before === null) return null

            return { member: written, before, changed: before !== role }
        }
    }
}
