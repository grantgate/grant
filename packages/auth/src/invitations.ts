// SPDX-License-Identifier: Apache-2.0
// Invitations to an organization (12 §11.2), in Better Auth's tables. Its own routes for them are closed over
// HTTP, as they ask for nothing but the invitation's id: Grant's routes stand in for them and ask for the
// secret of the link.

import type { Clock } from '@grantgate/core'
import type { AuthContext } from 'better-auth'
import { APIError } from 'better-auth/api'
import type { AuthCaller } from './caller.ts'
import { powerOf } from './role-step-up.ts'

export const INVITATION_SECONDS = 7 * 24 * 60 * 60

export const CLOSED_INVITATION_PATHS = [
    '/organization/invite-member',
    '/organization/accept-invitation',
    '/organization/reject-invitation',
    '/organization/cancel-invitation',
    '/organization/get-invitation',
    '/organization/list-invitations',
    '/organization/list-user-invitations'
]

/** Whether a member holding `giver` may give `role`: an owner or admin, and none above their own. */
export const mayGive = (giver: string | null, role: string) =>
    powerOf(giver) > 0 && powerOf(role) <= powerOf(giver)

export interface Invitation {
    id: string
    organizationId: string
    /** Lowercase, as the invitation was made. */
    email: string
    role: string
    status: string
    expiresAt: Date
    createdAt: Date
    inviterId: string
}

export type PendingInvitation = Invitation & {
    inviterName: string | null
    /** False once whoever sent it is no longer an owner or admin who may give its role: its link is dead. */
    usable: boolean
}

/** One invitation, with what is true of who sent it now. */
export type FoundInvitation = Invitation & {
    organizationName: string
    inviterName: string | null
    inviterRole: string | null
}

export interface InviteRefusal {
    refused: { status: number; code: string; message: string }
}

export type Accepted =
    /** A member now, by this invitation. The headers carry any cookie to send back. */
    | { outcome: 'joined'; headers: Headers }
    /** A member already, or by another way in the meantime: the invitation is closed. */
    | { outcome: 'member' }
    /**
     * Nothing was changed. 'gone' where it can no longer be taken, 'full' where the organization takes no
     * more members.
     */
    | { outcome: 'gone' | 'full' | 'other_address' | 'signed_out' }

export interface Invitations {
    /**
     * Sent as the signed-in person, `by`: Better Auth's own checks and the step-up rule judge it. Where `by`
     * may give that role, the dead invitations of the address are withdrawn first, and at the limit every
     * dead one is.
     */
    invite(
        headers: Headers,
        invite: { organizationId: string; email: string; role: 'owner' | 'admin' | 'member' },
        by: string
    ): Promise<Invitation | InviteRefusal>
    /** Those of the organization that are open (pending and not expired), newest first. */
    pending(organizationId: string): Promise<PendingInvitation[]>
    /** False where there is no such open invitation: taken, withdrawn, expired, or another organization's. */
    withdraw(organizationId: string, id: string): Promise<boolean>
    /** Takes the same reads whether there is one or not. */
    find(id: string): Promise<FoundInvitation | null>
    /**
     * Makes the signed-in person, `userId`, a member. Once they are one, the invitation is closed whatever
     * failed after, and every other one the address had; only a failure that left them out is thrown.
     * `about` names who asked and from where, for the record of what the join took.
     */
    accept(
        headers: Headers,
        invitation: Pick<Invitation, 'id' | 'organizationId' | 'email'>,
        userId: string,
        about?: { actor: string } & AuthCaller
    ): Promise<Accepted>
}

interface Row extends Omit<Invitation, 'role'> {
    role: string | null
}

const NOBODY = '00000000-0000-0000-0000-000000000000'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const invitation = (row: Row): Invitation => ({
    id: row.id,
    organizationId: row.organizationId,
    email: row.email,
    role: row.role ?? 'member',
    status: row.status,
    expiresAt: new Date(row.expiresAt),
    createdAt: new Date(row.createdAt),
    inviterId: row.inviterId
})

/** What `error` says, when it is an answer of Better Auth's and no failure. */
const answer = (error: unknown) =>
    error instanceof APIError && error.statusCode < 500
        ? { status: error.statusCode, code: error.body?.code ?? '', message: error.body?.message ?? '' }
        : undefined

/** What Better Auth refuses an accept with, on purpose. */
const NOT_TAKEN: Record<string, 'gone' | 'full' | 'other_address'> = {
    INVITATION_NOT_FOUND: 'gone',
    ORGANIZATION_NOT_FOUND: 'gone',
    INVALID_ID: 'gone',
    ORGANIZATION_MEMBERSHIP_LIMIT_REACHED: 'full',
    YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION: 'other_address'
}

export function invitations(library: {
    context(): Promise<{
        adapter: Pick<AuthContext['adapter'], 'findOne' | 'findMany' | 'updateMany'>
    }>
    /** The library's create-invitation, as the request's person. */
    create(headers: Headers, body: Parameters<Invitations['invite']>[1]): Promise<unknown>
    /** The library's accept-invitation; `added` is called once the member it makes is written for good. */
    accept(
        headers: Headers,
        invitationId: string,
        added: () => void,
        about?: { actor: string } & AuthCaller
    ): Promise<{ headers: Headers }>
    keepCookie(request: Headers, response: Headers): Promise<Headers>
    memberRole(userId: string, organizationId: string): Promise<string | null>
    log(message: string, error: unknown): void
    clock: Clock
    /** How many invitations of one organization may be open at once. */
    limit: number
}): Invitations {
    const { context, clock, limit, memberRole, log } = library

    /** Those that can still be taken: an expired one keeps the status `pending` in its row. */
    const open = (organizationId: string) => [
        { field: 'organizationId', value: organizationId },
        { field: 'status', value: 'pending' },
        { field: 'expiresAt', operator: 'gt' as const, value: clock.now() }
    ]

    /** The open ones, newest first, each with whether its sender may still give its role. */
    async function openIn(organizationId: string) {
        const { adapter } = await context()
        const rows = await adapter.findMany<Row>({
            model: 'invitation',
            where: open(organizationId),
            sortBy: { field: 'createdAt', direction: 'desc' }
        })
        const senders = [...new Set(rows.map(({ inviterId }) => inviterId))]
        const members = senders.length
            ? await adapter.findMany<{ userId: string; role: string }>({
                  model: 'member',
                  where: [
                      { field: 'organizationId', value: organizationId },
                      { field: 'userId', operator: 'in', value: senders }
                  ]
              })
            : []
        const roles = new Map(members.map(({ userId, role }) => [userId, role]))

        return rows.map(invitation).map((each) => ({
            ...each,
            usable: mayGive(roles.get(each.inviterId) ?? null, each.role)
        }))
    }

    async function withdraw(organizationId: string, id: string) {
        if (!UUID.test(id)) return false

        const { adapter } = await context()
        // Guarded by the status, as accepting is: of the two at once, one finds it pending. Where accepting
        // then fails, the library puts it back to pending: the list shows it again.
        const changed = await adapter.updateMany({
            model: 'invitation',
            where: [...open(organizationId), { field: 'id', value: id.toLowerCase() }],
            update: { status: 'canceled' }
        })

        return changed > 0
    }

    return {
        async invite(headers, invite, by) {
            const { organizationId, role } = invite
            const refused = (code: string, message: string) => ({ refused: { status: 403, code, message } })

            // Before anything is read or withdrawn. The library judges again as it makes the invitation.
            if (!UUID.test(organizationId) || !mayGive(await memberRole(by, organizationId), role)) {
                return refused('YOU_ARE_NOT_ALLOWED_TO_INVITE_USERS_TO_THIS_ORGANIZATION', 'Not allowed')
            }
            const pending = await openIn(organizationId)
            const full = pending.length >= limit
            const email = invite.email.toLowerCase()
            const dead = pending.filter((each) => !each.usable && (full || each.email === email))
            for (const { id } of dead) await withdraw(organizationId, id)
            // The library reads rows, expired ones too, and counts the rest: this counts what is open.
            if (pending.length - dead.length >= limit) {
                return refused('INVITATION_LIMIT_REACHED', 'Invitation limit reached')
            }
            try {
                return invitation((await library.create(headers, invite)) as Row)
            } catch (error) {
                const answered = answer(error)
                if (!answered) throw error

                return { refused: answered }
            }
        },

        async pending(organizationId) {
            const pending = await openIn(organizationId)
            const senders = [...new Set(pending.map(({ inviterId }) => inviterId))]
            const { adapter } = await context()
            const users = senders.length
                ? await adapter.findMany<{ id: string; name: string }>({
                      model: 'user',
                      where: [{ field: 'id', operator: 'in', value: senders }]
                  })
                : []
            const names = new Map(users.map(({ id, name }) => [id, name]))

            return pending.map((each) => ({ ...each, inviterName: names.get(each.inviterId) ?? null }))
        },

        withdraw,

        async find(id) {
            const { adapter } = await context()
            const one = <T>(model: string, value: string) =>
                adapter.findOne<T>({ model, where: [{ field: 'id', value }] })
            const row = await one<Row>('invitation', UUID.test(id) ? id.toLowerCase() : NOBODY)
            const organizationId = row?.organizationId ?? NOBODY
            const inviterId = row?.inviterId ?? NOBODY
            const organization = await one<{ name: string }>('organization', organizationId)
            const inviter = await one<{ name: string }>('user', inviterId)
            const member = await adapter.findOne<{ role: string }>({
                model: 'member',
                where: [
                    { field: 'organizationId', value: organizationId },
                    { field: 'userId', value: inviterId }
                ]
            })

            return row && organization
                ? {
                      ...invitation(row),
                      organizationName: organization.name,
                      inviterName: inviter?.name ?? null,
                      inviterRole: member?.role ?? null
                  }
                : null
        },

        async accept(headers, { id, organizationId, email }, userId, about) {
            const invitationId = id.toLowerCase()
            const isMember = async () => (await memberRole(userId, organizationId)) !== null
            /** Closes what is still pending of those `where` names. A failure to is logged, not thrown. */
            const close = async (
                status: 'accepted' | 'canceled',
                where: Array<{ field: string; value: string }>
            ) => {
                try {
                    const { adapter } = await context()
                    await adapter.updateMany({
                        model: 'invitation',
                        where: [...where, { field: 'status', value: 'pending' }],
                        update: { status }
                    })
                } catch (error) {
                    log('An invitation of someone who is a member could not be closed', error)
                }
            }
            /** Every invitation of theirs to the organization that is still pending, this one too. */
            const theirs = [
                { field: 'organizationId', value: organizationId },
                { field: 'email', value: email }
            ]

            if (await isMember()) {
                await close('canceled', theirs)
                return { outcome: 'member' }
            }
            let added = false
            try {
                const answered = await library.accept(
                    headers,
                    invitationId,
                    () => {
                        added = true
                    },
                    about
                )
                const cookies = await library.keepCookie(headers, answered.headers)
                await close('canceled', theirs)

                return { outcome: 'joined', headers: cookies }
            } catch (error) {
                const refused = answer(error)
                // A member whatever failed after: closed, so that a removal does not let the link back in.
                if (await isMember()) {
                    if (!refused) log('An invitation was taken, and what came after failed', error)
                    if (added) await close('accepted', [{ field: 'id', value: invitationId }])
                    await close('canceled', theirs)

                    return added ? { outcome: 'joined', headers: new Headers() } : { outcome: 'member' }
                }
                if (!refused) throw error
                if (refused.status === 401) return { outcome: 'signed_out' }

                const outcome = NOT_TAKEN[refused.code]
                if (!outcome) log('An invitation was refused for a reason Grant does not know', error)

                return { outcome: outcome ?? 'gone' }
            }
        }
    }
}
