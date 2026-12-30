// SPDX-License-Identifier: Apache-2.0
// Better Auth replaced, for route tests: the session is whatever user the `__Host-grant_session` cookie
// names, and each person's role per organization is set by the test.

import { type Auth, SESSION } from '@grantgate/auth'
import type { Store } from '@grantgate/db'

export interface Person {
    id: string
    active: string | null
    roles: Record<string, string>
    /** When they signed in; each request is a sign-in just now when unset. */
    signedInAt?: Date
    /** When a passkey proved them; unset, the sign-in was with one. Null for a provider's sign-in. */
    passkeyAt?: Date | null
    /** What a refused step-up finds they lack; a confirmation when unset. */
    lacks?: Awaited<ReturnType<Auth['stepUpLacks']>>
}

/**
 * A JSON body the server gets only when it asks for it, which is after it has read who is asking:
 * `meanwhile` runs then.
 */
export function heldBack(body: unknown, meanwhile: () => void) {
    return new ReadableStream<Uint8Array>(
        {
            pull(controller) {
                meanwhile()
                controller.enqueue(new TextEncoder().encode(JSON.stringify(body)))
                controller.close()
            }
        },
        { highWaterMark: 0 }
    )
}

export function fakeAuth(
    people: Map<string, Person>,
    now: () => Date = () => new Date(),
    expiresAt: (createdAt: Date) => Date = (createdAt) =>
        new Date(createdAt.getTime() + SESSION.idleSeconds * 1000)
): Auth {
    const personOf = (headers: Headers) => {
        const id = /(?:^|; )__Host-grant_session=([^;]+)/.exec(headers.get('cookie') ?? '')?.[1]

        return id ? people.get(id) : undefined
    }

    return {
        handler: async () => new Response(null, { status: 404 }),
        async getSession(headers) {
            const person = personOf(headers)
            const responseHeaders = new Headers()
            if (!person) return { session: null, headers: responseHeaders }
            const createdAt = person.signedInAt ?? now()
            return {
                session: {
                    user: {
                        id: person.id,
                        email: 'a@acme.test',
                        name: 'A',
                        emailVerified: true,
                        isInstanceAdmin: false
                    },
                    session: {
                        id: 's',
                        createdAt,
                        expiresAt: expiresAt(createdAt),
                        activeOrganizationId: person.active,
                        passkeyAt: person.passkeyAt === undefined ? createdAt : person.passkeyAt
                    }
                },
                headers: responseHeaders
            }
        },
        async peekSession(headers) {
            const person = personOf(headers)

            return person ? { userId: person.id, activeOrganizationId: person.active } : null
        },
        async organizations(headers) {
            const person = personOf(headers)

            return person ? Object.keys(person.roles).map((id) => ({ id, name: id, slug: id })) : null
        },
        passkeyCount: async () => 1,
        stepUpLacks: async (userId) =>
            [...people.values()].find((person) => person.id === userId)?.lacks ?? 'confirmation',
        async setActiveOrganization(headers, organizationId) {
            const person = personOf(headers)

            if (!person) {
                return null
            }

            person.active = organizationId
            return new Headers({ 'x-active-set': organizationId })
        },
        // The invitation and member routes run against the real library (invitations.test.ts).
        invitations: {} as Auth['invitations'],
        members: async () => [],
        // The real one takes an id in any case.
        memberRole: async (userId, organizationId) =>
            (people.get(userId) ?? people.get(userId.toLowerCase()))?.roles[organizationId.toLowerCase()] ??
            null
    }
}

/** The rows behind a person of `fakeAuth`, for what the store looks up itself: whether they are a member. */
export function seatMember(
    store: Pick<Store, 'authDatabase'>,
    member: { id: string; userId: string; organizationId: string; role: string }
) {
    const { db, schema } = store.authDatabase
    const insert = (name: string, values: object) =>
        // biome-ignore lint/suspicious/noExplicitAny: Store exposes the dialect-specific auth database as unknown.
        (db as any)
            .insert(schema[name] as never)
            .values(values)
            .onConflictDoNothing()
            .run()
    const { userId, organizationId } = member
    const stamps = { createdAt: new Date(0), updatedAt: new Date(0) }

    insert('auth_organization', { id: organizationId, name: 'Acme', slug: organizationId, ...stamps })
    insert('auth_user', { id: userId, name: member.role, email: `${userId}@acme.test`, ...stamps })
    insert('auth_member', { ...member, createdAt: stamps.createdAt })
}
