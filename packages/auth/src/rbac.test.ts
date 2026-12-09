// SPDX-License-Identifier: Apache-2.0
import { PERMISSIONS } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { permissionsOfOrgRole } from './rbac.ts'

describe('permissionsOfOrgRole', () => {
    it('gives owners and admins every permission, and members only project.create (12 §12.3)', () => {
        expect([...permissionsOfOrgRole('owner')].sort()).toEqual([...PERMISSIONS].sort())
        expect([...permissionsOfOrgRole('admin')].sort()).toEqual([...PERMISSIONS].sort())
        expect([...permissionsOfOrgRole('member')]).toEqual(['project.create'])
    })

    it('reads several roles as Better Auth stores them, and ignores roles it does not know', () => {
        expect(permissionsOfOrgRole('member, admin').has('token.manage')).toBe(true)
        expect(permissionsOfOrgRole('auditor').size).toBe(0)
        expect(permissionsOfOrgRole(null).size).toBe(0)
        expect(permissionsOfOrgRole('').size).toBe(0)
    })
})
