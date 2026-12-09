// SPDX-License-Identifier: Apache-2.0
// Better Auth replaced, for route tests: the session is whatever user the `__Host-grant_session` cookie
// names, and each person's role per organization is set by the test.

import type { Auth } from '@grantgate/auth'

export interface Person {
    id: string
    active: string | null
    roles: Record<string, string>
}

export function fakeAuth(people: Map<string, Person>, now: () => Date = () => new Date()): Auth {
    const personOf = (headers: Headers) => {
        const id = /(?:^|; )__Host-grant_session=([^;]+)/.exec(headers.get('cookie') ?? '')?.[1]

        return id ? people.get(id) : undefined
    }

    return {
        handler: async () => new Response(null, { status: 404 }),
        async getSession(headers) {
            const person = personOf(headers)

            return {
                session: person
                    ? {
                          user: {
                              id: person.id,
                              email: 'a@acme.test',
                              name: 'A',
                              emailVerified: true,
                              isInstanceAdmin: false
                          },
                          session: {
                              id: 's',
                              createdAt: now(),
                              expiresAt: now(),
                              activeOrganizationId: person.active
                          }
                      }
                    : null,
                headers: new Headers()
            }
        },
        async organizations(headers) {
            const person = personOf(headers)

            return person ? Object.keys(person.roles).map((id) => ({ id, name: id, slug: id })) : null
        },
        passkeyCount: async () => 1,
        async setActiveOrganization(headers, organizationId) {
            const person = personOf(headers)

            if (!person) {
                return null
            }

            person.active = organizationId
            return new Headers({ 'x-active-set': organizationId })
        },
        memberRole: async (userId, organizationId) => people.get(userId)?.roles[organizationId] ?? null
    }
}
