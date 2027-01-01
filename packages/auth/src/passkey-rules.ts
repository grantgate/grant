// SPDX-License-Identifier: Apache-2.0
// Who may add, rename or remove a passkey (12 §6). A passkey is what proves a person for step-up, so a
// session that only signed in can neither add one beside the person's own nor take theirs away. A person with
// none adds the first with a recent sign-in, which the passkey plugin asks for itself, and only one such
// registration runs at a time. Removing one withdraws the proof of the person's other sessions.

import type { Clock } from '@grantgate/core'
import { said, type Words } from '@grantgate/words'
import type { GenericEndpointContext } from 'better-auth'
import { APIError } from 'better-auth/api'
import { passkeyProofOf, SIGN_IN_PATH, signedIn, WITHDRAWN_PROOF } from './passkey-session.ts'
import { refuseAnotherViewer } from './session-viewer.ts'

const ADD = '/passkey/verify-registration'
const REGISTER = ['/passkey/generate-register-options', ADD]
const REMOVE = '/passkey/delete-passkey'
const CHANGE = [REMOVE, '/passkey/update-passkey']

/** How long a first registration keeps others out, should it never finish. */
const HOLD_MS = 60 * 1000

/** How often the hold is asked for when the database refuses it and yet nobody is found holding it. */
const HOLD_TRIES = 3

/**
 * Who adds or removes a passkey, and from which session, kept from before the request: the session may end
 * while it runs, signed out or confirmed in another tab, and what follows must be done all the same.
 */
interface PasskeyChange {
    userId: string
    sessionId: string
    /** A first registration holds the account. */
    held: boolean
}

/** What a `before` hook returns for Better Auth to keep `change` in the context `after` is given. */
const keep = (change: PasskeyChange) => ({ context: { context: { passkeyChange: change } } })

/** A refusal's code, and its sentence with what names it. */
const answer = (code: string, { detail, words }: { detail: string; words: Words }) => ({
    code,
    message: detail,
    words
})

export function passkeyRules(options: {
    clock: Clock
    /** How long a passkey proof counts. */
    proofSeconds: number
    log(level: 'info', message: string): void
}) {
    const { clock, proofSeconds, log } = options

    const counts = (proof: Date | null) =>
        proof !== null && clock.now().getTime() - proof.getTime() <= proofSeconds * 1000

    const holdOf = (userId: string) => ({ model: 'verification', where: [{ field: 'id', value: userId }] })

    /** One row per account, so that two first registrations cannot both find no passkey and both add one. */
    async function hold(ctx: GenericEndpointContext, userId: string) {
        const now = clock.now()

        // Left by a registration that never finished.
        await ctx.context.adapter.deleteMany({
            model: 'verification',
            where: [
                { field: 'id', value: userId },
                { field: 'expiresAt', operator: 'lt', value: now }
            ]
        })

        for (let tried = 1; ; tried += 1) {
            try {
                await ctx.context.adapter.create({
                    model: 'verification',
                    data: {
                        id: userId,
                        identifier: `adding-passkey:${userId}`,
                        value: 'held',
                        expiresAt: new Date(now.getTime() + HOLD_MS),
                        createdAt: now,
                        updatedAt: now
                    },
                    forceAllowId: true
                })
                return
            } catch (error) {
                if (await ctx.context.adapter.findOne(holdOf(userId))) {
                    const detail =
                        'Another passkey is being added to this account. Wait a minute, then try again.'
                    throw new APIError(
                        'CONFLICT',
                        answer('AUTH_PASSKEY_BUSY', said('auth.passkey_busy', { detail }))
                    )
                }
                // Nobody holds the account: whoever did finished before this look, and it can be taken now.
                // An error of another kind comes back on every try, and is passed on as it is.
                if (tried === HOLD_TRIES) throw error
            }
        }
    }

    const release = (ctx: GenericEndpointContext, userId: string) =>
        ctx.context.adapter.delete(holdOf(userId))

    /**
     * Withdraws the proof of the person's sessions other than the one that removed a passkey: one that passkey
     * signed in, a stolen one say, must not go on confirming. They stay signed in, and can confirm again with
     * a passkey that is still there. Sessions that never had a proof are left as they are.
     */
    const withdrawOtherProofs = (ctx: GenericEndpointContext, userId: string, keptSessionId: string) =>
        ctx.context.adapter.updateMany({
            model: 'session',
            where: [
                { field: 'userId', value: userId },
                { field: 'id', operator: 'ne', value: keptSessionId },
                { field: 'passkeyAt', operator: 'gt', value: WITHDRAWN_PROOF }
            ],
            update: { passkeyAt: WITHDRAWN_PROOF }
        })

    /**
     * A passkey removed while a sign-in with it was being checked was removed before that sign-in's session
     * existed, out of reach of the removal. So the session withdraws its own proof.
     */
    async function withdrawProofOfRemoved(ctx: GenericEndpointContext) {
        const made = ctx.context.newSession
        if (!made) return

        const where = [{ field: 'credentialID', value: ctx.body.response.id as string }]
        if (await ctx.context.adapter.findOne({ model: 'passkey', where })) return

        await ctx.context.adapter.update({
            model: 'session',
            where: [{ field: 'id', value: made.session.id }],
            update: { passkeyAt: WITHDRAWN_PROOF }
        })
    }

    return {
        /** For Better Auth's `hooks.before`: refuses a change to passkeys that the session may not make. */
        async before(ctx: GenericEndpointContext) {
            const registers = REGISTER.includes(ctx.path)
            if (!registers && !CHANGE.includes(ctx.path)) return

            // The plugin would make a session here without any proof of who asks.
            if (ctx.path === ADD && ctx.body?.createSession) {
                const detail =
                    'Adding a passkey does not sign you in. Send the request without createSession.'
                throw new APIError(
                    'BAD_REQUEST',
                    answer('AUTH_PASSKEY_NO_SIGN_IN', said('auth.passkey_no_sign_in', { detail }))
                )
            }

            const current = await signedIn(ctx, clock.now())
            // With no session, the endpoint answers 401 itself.
            if (!current) return

            refuseAnotherViewer(ctx.headers, current.user.id)

            const proof = await passkeyProofOf(ctx.context, current.session.id)
            const userId = current.user.id
            const change = { userId, sessionId: current.session.id, held: false }

            if (counts(proof)) {
                // Before the passkey goes, so that a failure on the way leaves too little proven, not too
                // much; sending the removal again then finishes it.
                if (ctx.path === REMOVE) await withdrawOtherProofs(ctx, userId, current.session.id)

                return ctx.path === ADD || ctx.path === REMOVE ? keep(change) : undefined
            }

            if (registers) {
                if (ctx.path === ADD) await hold(ctx, userId)

                const where = [{ field: 'userId', value: userId }]
                const first = !(await ctx.context.adapter.findOne({ model: 'passkey', where }))
                const withdrawn = proof?.getTime() === WITHDRAWN_PROOF.getTime()
                if (first && !withdrawn) return ctx.path === ADD ? keep({ ...change, held: true }) : undefined

                if (ctx.path === ADD) await release(ctx, userId)

                // Nothing is left to confirm with, so asking for that would lead nowhere.
                if (first) {
                    log('info', `Adding a passkey with a withdrawn proof was refused for account ${userId}`)
                    const detail =
                        'A passkey was removed from this account since you confirmed with one here. Sign out and sign in again, then add one.'
                    throw new APIError(
                        'FORBIDDEN',
                        answer('AUTH_PASSKEY_SIGN_IN_AGAIN', said('auth.passkey_sign_in_again', { detail }))
                    )
                }
            }

            log('info', `A passkey change that needs a passkey proof was refused for account ${userId}`)
            const detail = 'Confirm with your passkey, then try again.'
            throw new APIError(
                'FORBIDDEN',
                answer('auth.step_up_required', said('auth.step_up_required.passkey_change', { detail }))
            )
        },

        /**
         * For Better Auth's `hooks.after`: lets the next registration in, withdraws the proofs a removal or a
         * sign-in calls for, and logs what changed.
         */
        async after(
            ctx: GenericEndpointContext & {
                context: { returned?: unknown; passkeyChange?: PasskeyChange }
            }
        ) {
            if (ctx.path === SIGN_IN_PATH) return withdrawProofOfRemoved(ctx)

            const change = ctx.context.passkeyChange
            if (!change) return

            if (change.held) await release(ctx, change.userId)
            // Once more: a sign-in with the passkey may have been made while it was being removed.
            if (ctx.path === REMOVE) await withdrawOtherProofs(ctx, change.userId, change.sessionId)
            // A refusal comes here as the error it answers with.
            if (ctx.context.returned instanceof Error) return

            const done = ctx.path === ADD ? 'added to' : 'removed from'
            log('info', `A passkey was ${done} account ${change.userId}`)
        }
    }
}
