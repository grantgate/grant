// SPDX-License-Identifier: Apache-2.0
// Who is in an organization (12 §12.3), as Grant lists them: the library's own list is closed over HTTP.

import type { AuthContext } from 'better-auth'

export interface OrgMember {
    /** The membership's id, which the library's routes that change or remove one take. */
    id: string
    userId: string
    name: string
    email: string
    /** `owner`, `admin` or `member`; one name or several with commas. */
    role: string
}

/** Everyone in the organization, the earliest first. */
export async function orgMembers(
    adapter: Pick<AuthContext['adapter'], 'findMany'>,
    organizationId: string
): Promise<OrgMember[]> {
    const rows = await adapter.findMany<Pick<OrgMember, 'id' | 'userId' | 'role'>>({
        model: 'member',
        where: [{ field: 'organizationId', value: organizationId }],
        sortBy: { field: 'createdAt', direction: 'asc' }
    })
    const users = rows.length
        ? await adapter.findMany<{ id: string; name: string; email: string }>({
              model: 'user',
              where: [{ field: 'id', operator: 'in', value: rows.map(({ userId }) => userId) }]
          })
        : []
    const byId = new Map(users.map((user) => [user.id, user]))

    return rows.flatMap(({ id, userId, role }) => {
        const user = byId.get(userId)

        return user ? [{ id, userId, name: user.name, email: user.email, role }] : []
    })
}
