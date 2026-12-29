// SPDX-License-Identifier: Apache-2.0
import type { Change } from '@grantgate/core'
import { describe, expect, it, vi } from 'vitest'
import { tellingMembers } from './member-changes.ts'

const said = { organizationId: 'o1', userId: 'u1', actor: null }

describe('what sign-in reports of a member', () => {
    it.each(['onRolesTaken', 'onMemberRemoved', 'onMemberRoleChanged'] as const)(
        '%s is passed on, and tells that the person’s access changed',
        (report) => {
            const heard: Change[] = []
            const reports = { onRolesTaken: vi.fn(), onMemberRemoved: vi.fn(), onMemberRoleChanged: vi.fn() }
            const told = tellingMembers(reports, { tell: (change) => heard.push(change) })

            told[report](said as never)

            expect(reports[report]).toHaveBeenCalledWith(said)
            expect(heard).toEqual([{ kind: 'access', orgId: 'o1', userId: 'u1' }])
        }
    )
})
