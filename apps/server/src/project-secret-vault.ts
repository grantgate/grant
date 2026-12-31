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

/** Where a project's value is sealed to, for whoever seals or opens it. A name holds no `:`. */
export const projectSecretSlot = ({ projectId, connectionId, name, ...rest }: ProjectSecretSlot) => ({
    ...rest,
    // The name is bound too, as a row is read by it: moved under another name it does not open.
    scope: `${projectSecretScope(projectId, connectionId)}:name:${name}`
})

/** Its functions have names of their own, so that a SecretVault cannot be passed where this is asked for. */
export function projectSecretVault(vault: Pick<SecretVault, 'seal' | 'holds'>) {
    return {
        sealFor: (at: ProjectSecretSlot, plaintext: string) => vault.seal(projectSecretSlot(at), plaintext),
        holdsFor: (at: ProjectSecretSlot, sealed: SealedSecret, plaintext: string) =>
            vault.holds({ slot: projectSecretSlot(at), sealed }, plaintext)
    }
}

export type ProjectSecretVault = ReturnType<typeof projectSecretVault>
