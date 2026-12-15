// SPDX-License-Identifier: Apache-2.0

import type { Action, Environment } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { runApprovalPolicy, runApprovalRequirement } from './run-approval-policy.ts'

const now = new Date('2026-12-14T10:00:00Z')
const action = (approvals: Action['guards']['approvals'] = {}): Pick<Action, 'guards'> => ({
    guards: {
        run: { users: [], roles: [], groups: [] },
        approvals,
        freeze: 'block',
        reasonRequired: false
    }
})
const environment = (
    required: number,
    protectedEnvironment = false
): Pick<Environment, 'protected' | 'policies'> => ({
    protected: protectedEnvironment,
    policies: {
        approvals: { required, preventSelfApproval: true, expiresAfter: '2h' },
        freeze: [],
        freezeDates: [],
        freezeBehavior: 'block',
        businessHours: null
    }
})

describe('run admission approval policy', () => {
    it('resolves the approval duration without an admission clock', () => {
        expect(runApprovalRequirement(action(), null, false)).toEqual({ required: 0, durationMs: null })
        expect(
            runApprovalRequirement(action({ required: 2, expiresAfter: '1m' }), environment(3), true)
        ).toEqual({
            required: 3,
            durationMs: 60_000
        })
        expect(runApprovalRequirement(action(), null, true)).toEqual({ required: 1, durationMs: 86_400_000 })
    })

    it('does not set an expiry for a run that needs no approvals', () => {
        expect(
            runApprovalPolicy(action({ required: 0, expiresAfter: '1m' }), environment(0), false, now)
        ).toEqual({
            required: 0,
            expiresAt: null
        })
    })

    it.each([
        [action({ required: 3 }), environment(2), true, 3],
        [action({ required: 1 }), environment(3), false, 3],
        [action({ required: 0 }), environment(0, true), false, 1],
        [action({ required: 0 }), null, true, 1]
    ] as const)(
        'uses the strongest approval requirement: %#',
        (selectedAction, selectedEnvironment, rule, required) => {
            expect(runApprovalPolicy(selectedAction, selectedEnvironment, rule, now).required).toBe(required)
        }
    )

    it('uses the action expiry before the environment expiry or default', () => {
        expect(
            runApprovalPolicy(action({ required: 1, expiresAfter: '1m' }), environment(2), false, now)
                .expiresAt
        ).toEqual(new Date('2026-12-14T10:01:00Z'))
        expect(
            runApprovalPolicy(action({ required: 1, expiresAfter: '4h' }), environment(2), false, now)
                .expiresAt
        ).toEqual(new Date('2026-12-14T14:00:00Z'))
        expect(runApprovalPolicy(action(), environment(2), false, now).expiresAt).toEqual(
            new Date('2026-12-14T12:00:00Z')
        )
        expect(runApprovalPolicy(action(), null, true, now).expiresAt).toEqual(
            new Date('2026-12-15T10:00:00Z')
        )
    })

    it.each(['59s', '31d', `${'9'.repeat(400)}h`])(
        'defaults to 24h for a duration outside configured bounds: %s',
        (expiresAfter) => {
            expect(
                runApprovalPolicy(action({ required: 1, expiresAfter }), null, false, now).expiresAt
            ).toEqual(new Date('2026-12-15T10:00:00Z'))
        }
    )

    it('rejects a clock whose approval deadline cannot be represented', () => {
        const nearDateLimit = new Date(8_640_000_000_000_000 - 1)
        expect(() =>
            runApprovalPolicy(action({ required: 1, expiresAfter: '1m' }), null, false, nearDateLimit)
        ).toThrow(RangeError)
    })
})
