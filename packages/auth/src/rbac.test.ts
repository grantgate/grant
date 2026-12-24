// SPDX-License-Identifier: Apache-2.0
import { PERMISSIONS, PROJECT_ROLES } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { permissionsOfOrgRole, permissionsOfProjectRoles, rolesCancellingOthers } from './rbac.ts'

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

    it('gives each project role its permissions, together, and nothing for an unknown role', () => {
        expect([...permissionsOfProjectRoles(['viewer'])]).toEqual([])
        expect(permissionsOfProjectRoles(['deployer'])).toEqual(
            new Set(['release.create', 'action.run', 'run.cancel'])
        )
        expect(permissionsOfProjectRoles(['deployer', 'approver'])).toEqual(
            new Set(['release.create', 'action.run', 'run.cancel', 'run.approve', 'audit.read'])
        )
        expect(permissionsOfProjectRoles(['builder']).has('action.run')).toBe(false)
        expect(permissionsOfProjectRoles(['project_admin']).has('project.access.manage')).toBe(true)
        expect(permissionsOfProjectRoles(['project_admin']).has('org.connections.manage')).toBe(false)
        expect([...permissionsOfProjectRoles(['owner', 'nobody'])]).toEqual([])
    })

    it('lets only a project admin cancel a run someone else started (12 §12.3 P4)', () => {
        expect(rolesCancellingOthers([...PROJECT_ROLES])).toEqual(['project_admin'])
        expect(rolesCancellingOthers(['deployer', 'builder', 'approver', 'viewer'])).toEqual([])
    })
})
