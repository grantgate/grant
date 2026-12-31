// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { connectionRefusal } from './connection-limits.ts'

const PROJECT = '0193f2c4-0000-7000-8000-0000000000aa'
const open = { projectIds: null, protectedOnly: false }
const guarded = { protected: true }
const plain = { protected: false }

describe('connectionRefusal', () => {
    it('allows every project where none is listed, and those listed otherwise, whatever the case', () => {
        expect(connectionRefusal(open, PROJECT, plain)).toBeUndefined()

        const theirs = { ...open, projectIds: [PROJECT.toUpperCase()] }
        expect(connectionRefusal(theirs, PROJECT, plain)).toBeUndefined()
        for (const projectIds of [[], ['0193f2c4-0000-7000-8000-0000000000bb']]) {
            expect(connectionRefusal({ ...open, projectIds }, PROJECT, 'not_judged')).toBe(
                'project_not_allowed'
            )
        }
    })

    it('sends a protected-only connection to a protected environment alone', () => {
        const limits = { ...open, protectedOnly: true }

        expect(connectionRefusal(limits, PROJECT, guarded)).toBeUndefined()
        expect(connectionRefusal(limits, PROJECT, plain)).toBe('environment_not_protected')
        // Sent to no environment is not sent to a protected one; channels and sources are not sent to any.
        expect(connectionRefusal(limits, PROJECT, null)).toBe('environment_not_protected')
        expect(connectionRefusal(limits, PROJECT, 'not_judged')).toBeUndefined()
        expect(connectionRefusal({ ...limits, projectIds: [] }, PROJECT, guarded)).toBe('project_not_allowed')
    })
})
