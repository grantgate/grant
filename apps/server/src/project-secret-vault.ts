// SPDX-License-Identifier: Apache-2.0
// The vault as a project's secrets use it: a value is sealed for its project, its connection and its name,
// and none of them can be left out.

import { projectSecretScope } from '@grantgate/db'
import type { SealedSecret, SecretVault } from './secret-vault.ts'

export interface ProjectSecretSlot {
    orgId: string
    /** The ids of the project and the connection as they are stored. */
    projectId: string
    connectionId: string
    /** The name it is kept under, and read by. */
    name: string
    secretId: string
    version: number
}

/** Its functions have names of their own, so that a SecretVault cannot be passed where this is asked for. */
export function projectSecretVault(vault: Pick<SecretVault, 'seal' | 'holds'>) {
    // The name is bound too, as a row is read by it: moved under another name it does not open. A name holds
    // no `:`, so no two places are written the same.
    const slot = ({ projectId, connectionId, name, ...rest }: ProjectSecretSlot) => ({
        ...rest,
        scope: `${projectSecretScope(projectId, connectionId)}:name:${name}`
    })

    return {
        sealFor: (at: ProjectSecretSlot, plaintext: string) => vault.seal(slot(at), plaintext),
        holdsFor: (at: ProjectSecretSlot, sealed: SealedSecret, plaintext: string) =>
            vault.holds({ slot: slot(at), sealed }, plaintext)
    }
}

export type ProjectSecretVault = ReturnType<typeof projectSecretVault>
