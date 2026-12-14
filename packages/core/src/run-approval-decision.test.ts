// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { decideRunApproval } from './run-approval-decision.ts'

const now = new Date('2026-12-15T00:00:00Z')
const expiresAt = new Date(now.getTime() + 60_000)
const ready = {
    status: 'awaiting_approval',
    required: 2,
    expiresAt,
    now,
    approverId: 'bob',
    decision: 'approved',
    eligible: new Set(['alice', 'bob']),
    standardApprovedBy: ['alice']
} satisfies Parameters<typeof decideRunApproval>[0]

describe('run approval decision', () => {
    it('reaches quorum after a distinct eligible approval', () => {
        expect(decideRunApproval(ready)).toEqual({ kind: 'record', status: 'queued', approvals: 2 })
    })

    it('counts unique approvers who remain eligible and waits for replacements', () => {
        const eligible = new Set(['alice', 'bob', 'carol'])
        expect(
            decideRunApproval({
                ...ready,
                required: 3,
                eligible,
                standardApprovedBy: ['alice', 'alice', 'former']
            })
        ).toEqual({
            kind: 'record',
            status: 'awaiting_approval',
            approvals: 2
        })
        expect(decideRunApproval({ ...ready, eligible, standardApprovedBy: ['former'] })).toEqual({
            kind: 'record',
            status: 'awaiting_approval',
            approvals: 1
        })
    })

    it('never counts a decision twice and allows a different approver to veto', () => {
        expect(decideRunApproval({ ...ready, approverId: 'alice' })).toEqual({ kind: 'already_approved' })
        expect(decideRunApproval({ ...ready, approverId: 'alice', decision: 'rejected' })).toEqual({
            kind: 'already_approved'
        })
        expect(
            decideRunApproval({
                ...ready,
                decision: 'rejected',
                standardApprovedBy: ['alice', 'alice', 'former']
            })
        ).toEqual({
            kind: 'record',
            status: 'rejected',
            approvals: 1
        })
        expect(decideRunApproval({ ...ready, decision: 'rejected', approverId: 'former' })).toEqual({
            kind: 'ineligible'
        })
    })

    it('does not approve from an ineligible voter or from an unknown decision', () => {
        expect(decideRunApproval({ ...ready, approverId: 'former' })).toEqual({ kind: 'ineligible' })
        expect(decideRunApproval({ ...ready, decision: 'reject' as never })).toEqual({
            kind: 'invalid_decision'
        })
    })

    it.each([1, 5])('accepts valid quorum bounds: %s', (required) => {
        const standardApprovedBy = Array.from({ length: required - 1 }, (_, index) => `reviewer-${index}`)
        const eligible = new Set([...standardApprovedBy, ready.approverId])
        expect(decideRunApproval({ ...ready, required, standardApprovedBy, eligible })).toEqual({
            kind: 'record',
            status: 'queued',
            approvals: required
        })
    })

    it('does not accept decisions at the deadline or after the run leaves approval', () => {
        expect(decideRunApproval({ ...ready, now: new Date(expiresAt.getTime() - 1) }).kind).toBe('record')
        expect(decideRunApproval({ ...ready, now: expiresAt })).toEqual({ kind: 'expired' })
        expect(
            decideRunApproval({ ...ready, now: new Date(expiresAt.getTime() + 1), decision: 'rejected' })
        ).toEqual({ kind: 'expired' })
        expect(decideRunApproval({ ...ready, status: 'queued' })).toEqual({ kind: 'closed' })
        expect(decideRunApproval({ ...ready, status: 'rejected' })).toEqual({ kind: 'closed' })
    })

    it('compares the actual timestamp even when a Date overrides coercion', () => {
        class MisleadingDate extends Date {
            override valueOf() {
                return 0
            }
        }
        expect(decideRunApproval({ ...ready, now: new MisleadingDate(expiresAt.getTime()) })).toEqual({
            kind: 'expired'
        })
    })

    it.each([0, 6, 1.5, NaN])('refuses malformed approval counts: %s', (required) => {
        expect(decideRunApproval({ ...ready, required })).toEqual({ kind: 'invalid_policy' })
    })

    it('does not apply decisions with an absent or invalid deadline or clock', () => {
        expect(decideRunApproval({ ...ready, expiresAt: null })).toEqual({ kind: 'invalid_policy' })
        expect(decideRunApproval({ ...ready, expiresAt: expiresAt.toISOString() as never })).toEqual({
            kind: 'invalid_policy'
        })
        expect(decideRunApproval({ ...ready, now: undefined as never })).toEqual({ kind: 'invalid_policy' })
        expect(decideRunApproval({ ...ready, expiresAt: new Date(NaN) })).toEqual({ kind: 'invalid_policy' })
        expect(decideRunApproval({ ...ready, now: new Date(NaN) })).toEqual({ kind: 'invalid_policy' })
    })
})
