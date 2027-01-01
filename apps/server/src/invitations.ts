// SPDX-License-Identifier: Apache-2.0
// Invitations to an organization (12 §11.2). Owners and admins invite an email address and are answered
// with a link, this once; they list what is open and withdraw it. Whoever opens a link signs in, sees what it
// offers and accepts it. The link's secret is in the address's fragment and is sent in a body, so that no path
// or query a log keeps holds it.

import {
    type Auth,
    type FoundInvitation,
    isFresh,
    mayGive,
    ORG_ROLES,
    type PendingInvitation
} from '@grantgate/auth'
import type { Clock } from '@grantgate/core'
import { said } from '@grantgate/words'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import { type Caller, type ClientIp, callerOf } from './client-ip.ts'
import { emailAddress } from './email-address.ts'
import { passHeaders } from './headers.ts'
import type { InvitationTokens } from './invitation-token.ts'
import * as api from './invitations.docs.ts'
import { forbidden, notSignedIn, type OrgAuth, orgAccess, stepUpRefusal, wordedStepUp } from './org-access.ts'
import { type Problem, problem } from './problem.ts'
import { rateLimit } from './rate-limit.ts'

/** `org.member.*`. No address and no token. */
export type InvitationEvent = {
    type: 'org.member.invited' | 'org.member.invitation_withdrawn' | 'org.member.joined'
    orgId: string
    invitationId: string
    role?: string
    actor: string
} & Caller

export interface InvitationRouteOptions {
    auth: OrgAuth & Pick<Auth, 'invitations'>
    baseUrl: string
    tokens: InvitationTokens
    clock: Clock
    clientIp: ClientIp
    onEvent?: (event: InvitationEvent) => void
}

/** Tries to open a link, in a minute: from one address, and at one invitation. */
const PER_ADDRESS = 30
const PER_INVITATION = 10
/** Compared with where no invitation was found, so that both take the same work. */
const NO_INVITATION = { id: '', organizationId: '', email: '', role: '' }

const inviteBody = z.strictObject({ email: emailAddress, role: z.enum(ORG_ROLES) })
const tokenBody = z.strictObject({ token: z.string().max(200) })

const smallBody = bodyLimit({
    maxSize: 4 * 1024,
    onError: (c) =>
        problem(c, {
            status: 413,
            code: 'request.too_large',
            ...said('request.too_large.invitation', {
                title: 'Body too large',
                detail: 'An invitation request may be at most 4 KB.'
            })
        })
})

const view = ({ id, email, role, expiresAt, createdAt, inviterName, usable }: PendingInvitation) => ({
    id,
    email,
    role,
    invitedBy: inviterName,
    usable,
    expiresAt: expiresAt.toISOString(),
    createdAt: createdAt.toISOString()
})

const REFUSED: Record<string, Pick<Problem, 'code' | 'title' | 'detail' | 'words'>> = {
    USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION: {
        code: 'invitation.already_member',
        ...said('invitation.already_member.person', {
            title: 'Already a member',
            detail: 'This person is a member of the organization already.'
        })
    },
    USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION: {
        code: 'invitation.already_invited',
        ...said('invitation.already_invited', {
            title: 'Already invited',
            detail: 'This address has an open invitation. Withdraw it, then invite again for a new link.'
        })
    },
    INVITATION_LIMIT_REACHED: {
        code: 'invitation.limit',
        ...said('invitation.limit', {
            title: 'Too many open invitations',
            detail: 'The organization has as many open invitations as it may. Withdraw some, then invite again.'
        })
    }
}

const NOT_INVITED = 'Not invited'

/** A refusal the sign-in library words itself: its sentence is quoted, and one it leaves out is Grant's. */
export function otherRefusal(code: string, message: string) {
    if (code === 'YOU_ARE_NOT_ALLOWED_TO_INVITE_USERS_TO_THIS_ORGANIZATION') {
        return said('invitation.refused.not_allowed', { title: NOT_INVITED, detail: message })
    }
    if (!message) {
        const detail = 'Reload the page, then send the invitation again.'
        return said('invitation.refused.again', { title: NOT_INVITED, detail })
    }

    return said('invitation.refused.library', {
        params: { why: message },
        title: NOT_INVITED,
        detail: message
    })
}

export function orgInvitationRoutes(options: InvitationRouteOptions): Hono {
    const { auth, baseUrl, tokens, clock, clientIp, onEvent } = options
    const app = new Hono()

    /** The caller, when they may invite: owners and admins. */
    async function manager(c: Context) {
        const allowed = await orgAccess(c, auth)
        if (!allowed.ok || allowed.access.permissions.has('org.manage')) return allowed

        const { detail, words } = said('auth.forbidden.invite', {
            title: 'Needs org.manage',
            detail: 'Only owners and admins of the organization can invite people to it.'
        })
        return { ok: false as const, response: forbidden(c, 'org.manage', detail, words) }
    }

    app.get('/', describe(api.list))
    app.get('/', async (c) => {
        const allowed = await manager(c)
        if (!allowed.ok) return allowed.response

        const pending = await auth.invitations.pending(allowed.access.orgId)

        return c.json({ items: pending.map(view) } satisfies z.infer<typeof api.pending>)
    })

    app.post('/', describe(api.create, inviteBody))
    app.post('/', smallBody, async (c) => {
        const allowed = await manager(c)
        if (!allowed.ok) return allowed.response

        const body = await readBody(c, inviteBody)

        if (!body.ok) {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                ...said('validation.failed.invitation', {
                    title: 'Invalid invitation',
                    detail: 'Send {"email": "…", "role": "owner", "admin" or "member"}.'
                }),
                errors: body.issues
            })
        }

        const { orgId, orgRole, session } = allowed.access
        const { email, role } = body.value

        if (!mayGive(orgRole, role)) {
            return problem(c, {
                status: 403,
                code: 'auth.forbidden',
                ...said('auth.forbidden.invite_owner', {
                    title: 'Only an owner can invite an owner',
                    detail: 'Ask an owner of the organization to send this invitation.'
                })
            })
        }
        // 12 §6.1, ahead of the sign-in library's own check of it, to be answered as other routes answer.
        const unproved = async () => {
            const [what, then] = ['Inviting an owner or admin', 'send the request again']
            const refusal = await stepUpRefusal(auth, session.user.id, what, then, true, 'invite')

            return problem(c, wordedStepUp(refusal, 'invite'))
        }
        if (role !== 'member' && !isFresh(session, clock.now())) return unproved()

        const invite = { organizationId: orgId, email, role }
        const made = await auth.invitations.invite(c.req.raw.headers, invite, session.user.id)

        if ('refused' in made) {
            const { status, code, message } = made.refused
            const known = REFUSED[code]

            if (known) return problem(c, { status: 409, ...known })
            // The proof ran out since it was checked here.
            if (code.startsWith('auth.')) return unproved()
            // Signed out since the request was checked.
            if (status === 401) return notSignedIn(c)

            return problem(c, { status: 403, code: 'invitation.refused', ...otherRefusal(code, message) })
        }

        const actor = `user:${session.user.id}`
        onEvent?.({
            type: 'org.member.invited',
            orgId,
            invitationId: made.id,
            role: made.role,
            actor,
            ...callerOf(c, clientIp)
        })
        const link = new URL(`/invitations/${made.id}#token=${tokens.sign(made)}`, baseUrl).href
        const invitation = view({ ...made, inviterName: session.user.name, usable: true })

        // The only time the link leaves the server: kept by no cache.
        return c.json({ invitation, link } satisfies z.infer<typeof api.created>, 201, {
            'cache-control': 'no-store'
        })
    })

    app.delete('/:id', describe(api.withdraw))
    app.delete('/:id', async (c) => {
        const allowed = await manager(c)
        if (!allowed.ok) return allowed.response

        const { orgId, session } = allowed.access
        const invitationId = c.req.param('id')

        if (!(await auth.invitations.withdraw(orgId, invitationId))) {
            return problem(c, {
                status: 404,
                code: 'not_found',
                ...said('not_found.invitation', {
                    title: 'No open invitation',
                    detail: 'This organization has no open invitation with that id: it may have been taken, withdrawn or expired.'
                })
            })
        }
        const actor = `user:${session.user.id}`
        onEvent?.({
            type: 'org.member.invitation_withdrawn',
            orgId,
            invitationId,
            actor,
            ...callerOf(c, clientIp)
        })

        return c.body(null, 204)
    })

    return app
}

/** For whoever holds a link. They are signed in, and need not be in any organization. */
export function invitationRoutes(options: InvitationRouteOptions): Hono {
    const { auth, tokens, clock, clientIp, onEvent } = options
    const app = new Hono()
    const addresses = rateLimit({ max: PER_ADDRESS, windowMs: 60_000, clock })
    const invitations = rateLimit({ max: PER_INVITATION, windowMs: 60_000, clock })

    const tooMany = (c: Context) =>
        problem(
            c,
            {
                status: 429,
                code: 'rate_limited',
                ...said('rate_limited.invitation_link', {
                    title: 'Too many requests',
                    detail: 'Wait a minute, then try again.'
                })
            },
            { 'retry-after': '60' }
        )
    const signInFirst = (c: Context) =>
        problem(c, {
            status: 401,
            code: 'auth.unauthenticated',
            ...said('auth.unauthenticated.invitation', {
                title: 'Not signed in',
                detail: 'Sign in to open the invitation.'
            })
        })
    // One answer for every reason a link offers nothing, so that it tells nothing apart.
    const unusable = (c: Context) =>
        problem(c, {
            status: 404,
            code: 'invitation.unusable',
            ...said('invitation.unusable', {
                title: 'This invitation link does not work',
                detail: 'It may be incomplete, more than 7 days old, used or withdrawn. Ask whoever invited you for a new one.'
            })
        })
    const otherAddress = (c: Context, email: string) =>
        problem(c, {
            status: 403,
            code: 'invitation.other_address',
            ...said('invitation.other_address', {
                params: { email },
                title: 'Sent to another address',
                detail: `This invitation was sent to another address than ${email}. Sign out, then sign in with the address that was invited.`
            })
        })
    const alreadyMember = (c: Context, found: FoundInvitation) =>
        problem(c, {
            status: 409,
            code: 'invitation.already_member',
            ...said('invitation.already_member.you', {
                params: { organization: found.organizationName },
                title: 'Already a member',
                detail: `You are a member of ${found.organizationName} already.`
            }),
            organizationId: found.organizationId
        })

    /** Who asks and what their link offers them, or the answer that refuses them. */
    async function opened(c: Context) {
        const id = c.req.param('id') ?? ''
        const refuse = (response: Response) => ({ ok: false as const, response })

        const { session, headers } = await auth.getSession(c.req.raw.headers)
        passHeaders(c, headers)

        // Nothing is tried without a session, so only a signed-in person's tries are counted.
        if (!session) return refuse(signInFirst(c))
        // Per person too, so that nobody's tries at an id use up the invited person's.
        const link = `${session.user.id}|${id.slice(0, 40).toLowerCase().replaceAll(':', '')}`
        if (!addresses.take(clientIp(c) ?? '') || !invitations.take(link)) return refuse(tooMany(c))

        const body = await readBody(c, tokenBody)

        if (!body.ok) {
            return refuse(
                problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    ...said('validation.failed.invitation_token', {
                        title: 'Invalid request',
                        detail: 'Send {"token": "…"} with the token of the invitation link.'
                    }),
                    errors: body.issues
                })
            )
        }

        const found = await auth.invitations.find(id)
        const signed = tokens.matches(body.value.token, found ?? NO_INVITATION)
        const open =
            found !== null &&
            signed &&
            found.status === 'pending' &&
            found.expiresAt > clock.now() &&
            mayGive(found.inviterRole, found.role)

        if (!open) return refuse(unusable(c))

        if (found.email !== session.user.email.toLowerCase()) {
            return refuse(otherAddress(c, session.user.email))
        }
        const member = (await auth.memberRole(session.user.id, found.organizationId)) !== null

        return { ok: true as const, session, found, member }
    }

    const organizationOf = (found: FoundInvitation) => ({
        id: found.organizationId,
        name: found.organizationName
    })

    app.post('/:id/view', describe(api.open, tokenBody))
    app.post('/:id/view', smallBody, async (c) => {
        const asked = await opened(c)
        if (!asked.ok) return asked.response

        const { found, member } = asked

        return c.json({
            organization: organizationOf(found),
            email: found.email,
            role: found.role,
            invitedBy: found.inviterName,
            expiresAt: found.expiresAt.toISOString(),
            member
        } satisfies z.infer<typeof api.offer>)
    })

    app.post('/:id/accept', describe(api.accept, tokenBody))
    app.post('/:id/accept', smallBody, async (c) => {
        const asked = await opened(c)
        if (!asked.ok) return asked.response

        const { session, found } = asked
        const taken = await auth.invitations.accept(c.req.raw.headers, found, session.user.id, {
            actor: session.user.id,
            ...callerOf(c, clientIp)
        })

        if (taken.outcome !== 'joined') {
            if (taken.outcome === 'member') return alreadyMember(c, found)
            if (taken.outcome === 'gone') return unusable(c)
            if (taken.outcome === 'signed_out') return signInFirst(c)
            if (taken.outcome === 'other_address') return otherAddress(c, session.user.email)

            return problem(c, {
                status: 409,
                code: 'invitation.organization_full',
                ...said('invitation.organization_full', {
                    title: 'No room for another member',
                    detail: 'The organization takes no more members. Tell whoever invited you.'
                })
            })
        }
        passHeaders(c, taken.headers)
        onEvent?.({
            type: 'org.member.joined',
            orgId: found.organizationId,
            invitationId: found.id,
            role: found.role,
            actor: `user:${session.user.id}`,
            ...callerOf(c, clientIp)
        })

        return c.json({
            organization: organizationOf(found),
            role: found.role
        } satisfies z.infer<typeof api.joined>)
    })

    return app
}
