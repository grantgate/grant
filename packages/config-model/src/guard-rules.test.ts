// SPDX-License-Identifier: Apache-2.0
// The rules a run is held to before it is sent, which the server decides by and the dashboard says.

import { describe, expect, it } from 'vitest'
import {
    actionPlaces,
    approverList,
    confirmationAsked,
    DEFAULT_GUARDRAILS,
    needsStepUp,
    preventsSelfApproval,
    ruleApplies,
    runApprovalRequirement,
    runApproverPrincipals
} from './guard-rules.ts'
import type { Action, Environment } from './schema.ts'

const nobody = { roles: [], users: [], groups: [] }
const approvers = { ...nobody, roles: ['approver' as const] }
const action = (guards: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
    ({
        style: 'default',
        availability: { environments: [] },
        ...over,
        guards: { approvals: {}, reasonRequired: false, ...guards }
    }) as unknown as Action
const environment = (over: Record<string, unknown> = {}, policies: Record<string, unknown> = {}) =>
    ({
        id: 'production',
        name: 'Production',
        protected: false,
        ...over,
        policies: {
            approvals: { preventSelfApproval: true, expiresAfter: '24h' },
            ...policies
        }
    }) as unknown as Environment

describe('who may approve', () => {
    it('is the action’s own list, or else the environment’s', () => {
        const there = environment({}, { approvals: { approvers } })

        expect(approverList(action(), there)).toBe(approvers)
        expect(approverList(action({ approve: nobody }), there)).toBe(nobody)
        expect(approverList(action(), null)).toBeUndefined()
    })

    it('is the holders of the role where the list names nobody, and nobody where it names groups alone', () => {
        expect(runApproverPrincipals(action({ approve: nobody }), null)).toBeUndefined()
        const teams = { ...nobody, groups: ['ops'] }
        expect(runApproverPrincipals(action({ approve: teams }), null)).toBe(teams)
    })
})

describe('where an action runs', () => {
    const config = { environments: [environment({ id: 'staging' }), environment()] }

    it('is its environments, or without one where it names none', () => {
        const placed = action({}, { availability: { environments: ['production'] } })

        expect(actionPlaces(config, placed).map((place) => place?.id)).toEqual(['production'])
        expect(actionPlaces(config, action())).toEqual([null])
    })
})

describe('how many have to approve', () => {
    it('is the most that the action, the environment, a rule or the guardrail asks', () => {
        const required = (guards: number | undefined, there: Environment | null, rule = false) =>
            runApprovalRequirement(action({ approvals: { required: guards } }), there, rule).required
        const two = environment({}, { approvals: { required: 2 } })

        expect(required(undefined, null)).toBe(0)
        expect(required(undefined, null, true)).toBe(1)
        expect(required(1, two)).toBe(2)
        expect(required(3, two)).toBe(3)
        expect(required(0, environment({ protected: true }))).toBe(DEFAULT_GUARDRAILS.minApprovalsOnProtected)
    })

    it('holds for what the action says, else the environment, else a day', () => {
        const lasts = (own: string | undefined, theirs: string | undefined) =>
            runApprovalRequirement(
                action({ approvals: { required: 1, expiresAfter: own } }),
                environment({}, { approvals: { expiresAfter: theirs } }),
                false
            ).durationMs

        expect(lasts('1h', '2h')).toBe(3_600_000)
        expect(lasts(undefined, '2h')).toBe(7_200_000)
        expect(lasts(undefined, undefined)).toBe(86_400_000)
        expect(lasts('31d', undefined)).toBe(86_400_000)
        expect(runApprovalRequirement(action(), null, false).durationMs).toBeNull()
    })
})

describe('whether whoever asks may approve', () => {
    it.each<[boolean, boolean | undefined, boolean | undefined, boolean]>([
        [true, false, false, true],
        [false, true, false, true],
        [false, false, true, true],
        [false, undefined, undefined, true],
        [false, false, undefined, false],
        [false, undefined, false, false],
        [false, false, false, false]
    ])('protected %s, action %s, environment %s: kept from it %s', (isProtected, own, theirs, kept) => {
        const there = environment({ protected: isProtected }, { approvals: { preventSelfApproval: theirs } })

        expect(preventsSelfApproval(action({ approvals: { preventSelfApproval: own } }), there)).toBe(kept)
    })
})

describe('whether a passkey confirms', () => {
    it('is where the environment is protected, or it or the action asks', () => {
        expect(needsStepUp(action(), environment())).toBe(false)
        expect(needsStepUp(action(), null)).toBe(false)
        expect(needsStepUp(action(), environment({ protected: true }))).toBe(true)
        expect(needsStepUp(action({ stepUp: true }), null)).toBe(true)
        expect(needsStepUp(action(), environment({}, { stepUp: true }))).toBe(true)
    })
})

describe('how a start is confirmed', () => {
    const asked = (
        guards: Record<string, unknown>,
        there: Environment | null,
        {
            style = 'default',
            visibility = 'available'
        }: { style?: string; visibility?: 'available' | 'warned' } = {}
    ) => confirmationAsked(action(guards, { style }), there, { visibility }, ' v1 ')
    const protectedPlace = environment({ protected: true })

    it('is not where nothing asks, and in a dialog where the place is protected or the action says so', () => {
        expect(asked({}, environment())).toEqual({ confirm: null, reasonRequired: false })
        expect(asked({ reasonRequired: true }, null)).toEqual({ confirm: null, reasonRequired: true })
        expect(asked({}, protectedPlace).confirm).toEqual({ kind: 'dialog' })
        expect(asked({ confirm: 'dialog' }, null).confirm).toEqual({ kind: 'dialog' })
        expect(asked({ confirm: 'none' }, protectedPlace).confirm).toEqual({ kind: 'dialog' })
    })

    it('is by typing, with a reason, where the action says so, a rule warns, or a danger is protected', () => {
        const typed = (expected: string) => ({ confirm: { kind: 'typed', expected }, reasonRequired: true })

        expect(asked({ confirm: 'typed' }, protectedPlace)).toEqual(typed('Production'))
        expect(asked({ confirm: 'typed' }, null)).toEqual(typed('v1'))
        expect(asked({}, environment(), { visibility: 'warned' })).toEqual(typed('Production'))
        expect(asked({}, protectedPlace, { style: 'danger' })).toEqual(typed('Production'))
        expect(asked({}, environment(), { style: 'danger' }).confirm).toBeNull()
    })
})

describe('which releases and places a rule is asked of', () => {
    const rule = (releaseTypes: string[] = [], environments: string[] = []) => ({
        appliesTo: { releaseTypes, environments }
    })
    const asked = (of: ReturnType<typeof rule>, place: string | null) =>
        ruleApplies(of, { release: { type: 'ota' }, environment: place === null ? null : { id: place } })

    it('is every one where it names none, else those it names', () => {
        expect(asked(rule(), null)).toBe(true)
        expect(asked(rule(['ota'], ['production']), 'production')).toBe(true)
        expect(asked(rule(['web']), 'production')).toBe(false)
        expect(asked(rule([], ['production']), 'staging')).toBe(false)
        // A rule of some environments says nothing of a run without one.
        expect(asked(rule([], ['production']), null)).toBe(false)
    })
})
