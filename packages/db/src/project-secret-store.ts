// SPDX-License-Identifier: Apache-2.0
// A project's own secrets. Each value belongs to one project and one connection, is kept
// under that scope and is sent only to that connection's address: moving the address or deleting the
// connection removes it, in the same write. The store never sees a value: what it keeps was sealed first.

import { UNSTARTED_RUN_STATUSES } from '@grantgate/config-model'
import type { OrgScope } from '@grantgate/core'
import { sameId } from './config-store.ts'
import type { KeptSecret, SealedSecretRow, SecretMeta } from './connection-store.ts'

/** The most values one project keeps for one connection. */
export const MAX_PROJECT_SECRETS = 50

/** A run in one of these is still to be sent, or may be. */
export const UNSENT_RUN_STATUSES = [...UNSTARTED_RUN_STATUSES, 'queued'] as const

/** The scope one project's values for one connection are kept under. */
export const projectSecretScope = (projectId: string, connectionId: string) =>
    `project:${sameId(projectId)}${projectScopeEnding(connectionId)}`

/** How every project's scope for a connection ends. Match with it only for an id that is a UUID. */
export const projectScopeEnding = (connectionId: string) => `:connection:${sameId(connectionId)}`

export interface ProjectSecretMeta extends SecretMeta {
    connectionId: string
    updatedBy: string | null
}

/** A value that goes, or went, with its connection or the connection's address. */
export interface ProjectSecretRemoval {
    id: string
    projectId: string
    name: string
    version: number
    fingerprint: string
}

export const removalOf = ({
    scope,
    ...row
}: Omit<ProjectSecretRemoval, 'projectId'> & { scope: string }): ProjectSecretRemoval => ({
    ...row,
    projectId: scope.split(':')[1] ?? ''
})

export interface ProjectSecretPlace {
    projectId: string
    connectionId: string
}

export interface ProjectSecretWrite extends ProjectSecretPlace {
    /** The row version of the connection the writer saw: the value goes to the address shown with it. */
    connectionRowVersion: number
    /** Version 1 for a new name; else the id of the value replaced and the version after the one it holds. */
    secret: SealedSecretRow
    by: string
    now: Date
}

/**
 * `stale`: the value or the connection changed since it was read. `full`: MAX_PROJECT_SECRETS are kept.
 * `archived`: the project is, and takes no change.
 */
export type ProjectSecretWriteResult = 'written' | 'stale' | 'not_found' | 'full' | 'archived'
export type ProjectSecretDeleteResult = 'deleted' | 'stale' | 'not_found' | 'archived'

/**
 * The project and the connection of every call must both be of the organization: otherwise there is nothing
 * to read, and nothing is written.
 */
export interface ProjectSecretStore {
    /** By connection name, then by name. */
    listProjectSecrets(scope: OrgScope, projectId: string): Promise<ProjectSecretMeta[]>
    /** All or nothing, against the version of the value and of the connection. */
    writeProjectSecret(scope: OrgScope, write: ProjectSecretWrite): Promise<ProjectSecretWriteResult>
    /**
     * Removes the value of this name, only while it is this id at this version. The name is part of what is
     * removed: whoever may remove it is judged by the name, so an id of another name removes nothing.
     */
    deleteProjectSecret(
        scope: OrgScope,
        remove: ProjectSecretPlace & { name: string; id: string; version: number }
    ): Promise<ProjectSecretDeleteResult>
    /**
     * The configuration documents that runs of the project not sent yet were started with: what such a run
     * reads it reads by its own document, whatever has been published since.
     */
    unsentRunDocuments(scope: OrgScope, projectId: string): Promise<unknown[]>
    /**
     * A value, sealed, with the row version of its connection read in the same statement: who sends it
     * compares that with the version it took the address from. Undefined when the project or the connection
     * is not there.
     */
    readProjectSecret(
        scope: OrgScope,
        place: ProjectSecretPlace & { name: string }
    ): Promise<KeptSecret | undefined>
}
