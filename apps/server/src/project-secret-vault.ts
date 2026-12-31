// SPDX-License-Identifier: Apache-2.0
// The vault as a project's secrets use it: a value is sealed for its project and connection, and neither can
// be left out.

import { projectSecretScope } from '@grantgate/db'
import type { SealedSecret, SecretVault } from './secret-vault.ts'

export interface ProjectSecretSlot {
    orgId: string
    /** The ids of the project and the connection as they are stored. */
    projectId: string
    connectionId: string
    secretId: string
    version: number
}

/** Its functions have names of their own, so that a SecretVault cannot be passed where this is asked for. */
export function projectSecretVault(vault: Pick<SecretVault, 'seal' | 'holds'>) {
    const slot = ({ projectId, connectionId, ...rest }: ProjectSecretSlot) => ({
        ...rest,
        scope: projectSecretScope(projectId, connectionId)
    })

    return {
        sealFor: (at: ProjectSecretSlot, plaintext: string) => vault.seal(slot(at), plaintext),
        holdsFor: (at: ProjectSecretSlot, sealed: SealedSecret, plaintext: string) =>
            vault.holds({ slot: slot(at), sealed }, plaintext)
    }
}

export type ProjectSecretVault = ReturnType<typeof projectSecretVault>
