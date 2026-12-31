// SPDX-License-Identifier: Apache-2.0

import { projectSecretScope } from '@grantgate/db'
import { describe, expect, it } from 'vitest'
import { projectSecretVault } from './project-secret-vault.ts'
import { createSecretVault } from './secret-vault.ts'

const vault = createSecretVault([Buffer.alloc(32, 9).toString('base64')])
const at = {
    orgId: '0193d1f2-7a00-7000-8000-0000000000a1',
    projectId: '0193d1f2-7a00-7000-8000-0000000000b1',
    connectionId: '0193d1f2-7a00-7000-8000-0000000000c1',
    secretId: '0193d1f2-7a00-7000-8000-0000000000d1',
    version: 1
}

describe("the vault of a project's secrets", () => {
    it('seals a value that opens for its own project and connection only', () => {
        const project = projectSecretVault(vault)
        const sealed = project.sealFor(at, 'a value')
        const { projectId, connectionId, ...slot } = at
        const other = '0193d1f2-7a00-7000-8000-0000000000e1'

        expect(vault.open({ ...slot, scope: projectSecretScope(projectId, connectionId) }, sealed)).toBe(
            'a value'
        )
        expect(() => vault.open(slot, sealed)).toThrow()
        expect(project.holdsFor(at, sealed, 'a value')).toBe(true)

        for (const elsewhere of [{ projectId: other }, { connectionId: other }]) {
            expect(project.holdsFor({ ...at, ...elsewhere }, sealed, 'a value')).toBe(false)
        }
    })
})
