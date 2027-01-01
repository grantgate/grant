// SPDX-License-Identifier: Apache-2.0
// Giving someone more power in an organization needs a passkey confirmation (12 §6.1): making them an admin or
// owner, by changing their role or by invitation, and giving such an invitation more time. Better Auth's own
// routes do these, so the rule stands before them. Whoever those routes refuse is left to them: a passkey
// would change nothing there.

import type { Clock } from '@grantgate/core'
import { said, type Words } from '@grantgate/words'
import type { GenericEndpointContext } from 'better-auth'
import { APIError } from 'better-auth/api'
import { passkeyProofOf, signedIn } from './passkey-session.ts'

const CHANGE = '/organization/update-member-role'
const INVITE = '/organization/invite-member'

interface Member {
    organizationId: string
    role: string
}

/** The most a role gives: `role` is one name or several, as Better Auth reads and stores them. */
export function powerOf(role: unknown) {
    const names = [role].flat().flatMap((each) => (typeof each === 'string' ? each.split(',') : []))
    const power = names.map((name) => (name.trim() === 'owner' ? 2 : name.trim() === 'admin' ? 1 : 0))

    return Math.max(0, ...power)
}

const WHAT = 'Making someone an owner or admin needs a passkey confirmation'

export function roleStepUp(options: {
    clock: Clock
    /** How long a passkey proof counts. */
    proofSeconds: number
    /** Why this server cannot take a passkey, where it cannot. */
    unavailable: string | undefined
    log(level: 'info', message: string): void
}) {
    const { clock, proofSeconds, unavailable, log } = options

    /** What the member `body` names holds, and what they are to hold. */
    async function change(ctx: GenericEndpointContext, organizationId: string) {
        if (typeof ctx.body.memberId !== 'string') return undefined

        const where = [{ field: 'id', value: ctx.body.memberId }]
        const target = await ctx.context.adapter.findOne<Member>({ model: 'member', where })

        return target?.organizationId === organizationId
            ? { held: powerOf(target.role), given: powerOf(ctx.body.role) }
            : undefined
    }

    /** What an invitation is to give. Sending one again keeps the role it has, whatever the body says. */
    async function invitation(ctx: GenericEndpointContext, organizationId: string) {
        const { email, role, resend } = ctx.body
        if (typeof email !== 'string') return undefined
        if (resend !== true) return { held: 0, given: powerOf(role) }

        const pending = await ctx.context.adapter.findMany<{ role: string; expiresAt: Date | string }>({
            model: 'invitation',
            where: [
                { field: 'email', value: email.toLowerCase() },
                { field: 'organizationId', value: organizationId },
                { field: 'status', value: 'pending' }
            ]
        })
        const open = pending.filter(({ expiresAt }) => new Date(expiresAt) > clock.now())

        // With none to send again, a new one is made with the body's role.
        return { held: 0, given: powerOf(open.length ? open.map((each) => each.role) : role) }
    }

    /** A refusal's code, and its sentence with what names it. */
    const answer = (code: string, { detail, words }: { detail: string; words: Words }) => ({
        code,
        message: detail,
        words
    })

    async function refusal(ctx: GenericEndpointContext, userId: string) {
        if (unavailable) {
            const detail = `${WHAT}, and this server cannot take one: ${unavailable}. Ask whoever runs Grant to fix that.`

            return answer(
                'auth.passkey_unavailable',
                said('auth.passkey_unavailable.role', { params: { why: unavailable }, detail })
            )
        }
        const where = [{ field: 'userId', value: userId }]

        if (await ctx.context.adapter.findOne({ model: 'passkey', where })) {
            const minutes = proofSeconds / 60
            const detail = `${WHAT} from the last ${minutes} minutes. Confirm with your passkey, then send the request again.`

            return answer(
                'auth.step_up_required',
                said('auth.step_up_required.role', { params: { minutes }, detail })
            )
        }
        const detail = `${WHAT}, and you have no passkey yet. Add one on the Passkeys page of the dashboard (/account/passkeys), then confirm with it and send the request again.`

        return answer('auth.passkey_required', said('auth.passkey_required.role', { detail }))
    }

    return {
        /** For Better Auth's `hooks.before`. */
        async before(ctx: GenericEndpointContext) {
            if ((ctx.path !== CHANGE && ctx.path !== INVITE) || !ctx.body) return

            const current = await signedIn(ctx, clock.now())
            // With no session, the endpoint answers 401 itself.
            if (!current) return

            const organizationId = ctx.body.organizationId || current.session.activeOrganizationId
            if (typeof organizationId !== 'string') return

            const mine = await ctx.context.adapter.findOne<Member>({
                model: 'member',
                where: [
                    { field: 'organizationId', value: organizationId },
                    { field: 'userId', value: current.user.id }
                ]
            })
            const mayGive = powerOf(mine?.role)
            // A member or a stranger gives no role, and the endpoint says so.
            if (mayGive === 0) return

            const asked = await (ctx.path === CHANGE ? change : invitation)(ctx, organizationId)
            // Nothing more than is held, or more than the caller may give: no passkey is asked for.
            if (!asked || asked.given <= asked.held || asked.given > mayGive) return

            const proof = await passkeyProofOf(ctx.context, current.session.id)
            if (proof && clock.now().getTime() - proof.getTime() <= proofSeconds * 1000) return

            log('info', `A step-up was refused for account ${current.user.id}`)
            throw new APIError('FORBIDDEN', await refusal(ctx, current.user.id))
        }
    }
}
