// SPDX-License-Identifier: Apache-2.0

import type { Action, Environment } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { isRunApproverEligible } from './run-approver.ts'

type Candidate = Parameters<typeof isRunApproverEligible>[3]
const actor: Candidate = {
    userId: 'reviewer',
    orgRole: 'member',
    projectRoles: ['approver'],
    verifiedEmail: 'reviewer@example.test'
}
const action = (guards: Partial<Action['guards']> = {}): Pick<Action, 'guards'> => ({
    guards: {
        run: { users: [], roles: [], groups: [] },
        approvals: {},
        freeze: 'block',
        reasonRequired: false,
        ...guards
    }
})
const env = (
    approvals: Partial<Environment['policies']['approvals']> = {},
    protectedEnvironment = false
): Pick<Environment, 'protected' | 'policies'> => ({
    protected: protectedEnvironment,
    policies: {
        approvals: { preventSelfApproval: true, expiresAfter: '24h', ...approvals },
        freeze: [],
        freezeDates: [],
        freezeBehavior: 'block',
        businessHours: null
    }
})
const principals = (...users: string[]) => ({ users, roles: [], groups: [] })

describe('run approver eligibility', () => {
    it('requires live membership and approval permission even when named', () => {
        const selected = action({ approve: principals('reviewer@example.test') })
        expect(isRunApproverEligible(selected, null, 'user:requester', actor)).toBe(true)
        expect(
            isRunApproverEligible(selected, null, 'user:requester', { ...actor, projectRoles: ['deployer'] })
        ).toBe(false)
        expect(isRunApproverEligible(selected, null, 'user:requester', { ...actor, orgRole: null })).toBe(
            false
        )
        expect(
            isRunApproverEligible(selected, null, 'user:requester', { ...actor, verifiedEmail: null })
        ).toBe(false)
    })

    it('uses the action principal list before the environment, matching verified email without case', () => {
        const environment = env({ approvers: principals('REVIEWER@example.test') })
        expect(isRunApproverEligible(action(), environment, 'user:requester', actor)).toBe(true)
        expect(
            isRunApproverEligible(
                action({ approve: principals('other@example.test') }),
                environment,
                'user:requester',
                actor
            )
        ).toBe(false)
        expect(
            isRunApproverEligible(
                action({ approve: { ...principals(), groups: ['release-team'] } }),
                environment,
                'user:requester',
                actor
            )
        ).toBe(false)
    })

    it('accepts approvers and inherited administrators with default principals, not arbitrary members', () => {
        expect(isRunApproverEligible(action({ approve: principals() }), null, 'user:requester', actor)).toBe(
            true
        )
        expect(
            isRunApproverEligible(action(), null, 'user:requester', {
                ...actor,
                projectRoles: [],
                orgRole: 'member, admin'
            })
        ).toBe(true)
        expect(
            isRunApproverEligible(action(), null, 'user:requester', {
                ...actor,
                projectRoles: ['project_admin']
            })
        ).toBe(true)
        expect(isRunApproverEligible(action(), null, 'user:requester', { ...actor, projectRoles: [] })).toBe(
            false
        )
    })

    it('checks explicit roles even for candidates with approval permission', () => {
        const admins = action({ approve: { ...principals(), roles: ['project_admin'] } })
        expect(isRunApproverEligible(admins, null, 'user:requester', actor)).toBe(false)
        expect(
            isRunApproverEligible(admins, null, 'user:requester', {
                ...actor,
                projectRoles: ['project_admin']
            })
        ).toBe(true)
        expect(
            isRunApproverEligible(admins, null, 'user:requester', {
                ...actor,
                orgRole: 'owner',
                projectRoles: []
            })
        ).toBe(true)
    })

    it('uses default principals when the action explicitly supplies an empty list', () => {
        const environment = env({ approvers: principals('other@example.test') })
        expect(isRunApproverEligible(action(), environment, 'user:requester', actor)).toBe(false)
        expect(
            isRunApproverEligible(action({ approve: principals() }), environment, 'user:requester', actor)
        ).toBe(true)
    })

    it('defaults to no self-approval and cannot weaken an environment or protected restriction', () => {
        const optOut = action({ approvals: { preventSelfApproval: false } })
        const requester = `user:${actor.userId}`
        const optIn = action({ approvals: { preventSelfApproval: true } })
        expect(isRunApproverEligible(optIn, env({ preventSelfApproval: false }), requester, actor)).toBe(
            false
        )
        expect(isRunApproverEligible(action(), null, requester, actor)).toBe(false)
        expect(isRunApproverEligible(optOut, null, requester, actor)).toBe(true)
        expect(isRunApproverEligible(action(), null, actor.userId, actor)).toBe(false)
        expect(isRunApproverEligible(optOut, null, actor.userId, actor)).toBe(true)
        expect(isRunApproverEligible(optOut, env(), actor.userId, actor)).toBe(false)
        expect(
            isRunApproverEligible(optOut, env({ preventSelfApproval: false }, true), actor.userId, actor)
        ).toBe(false)
    })
})
