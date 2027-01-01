// SPDX-License-Identifier: Apache-2.0
// An organization's connections and their sealed secrets (.plan/10 §6.1, §6.2). A connection and its secrets
// are written together, all or nothing; an update names the row version it read, so one made from an older
// read changes nothing. The store never sees a secret's value: what it keeps was sealed before it came here.

import type { ConnectionLimits, ConnectionStatus } from '@grantgate/config-model'
import type { OrgScope } from '@grantgate/core'
import { sameId } from './config-store.ts'
import type { ProjectSecretRemoval } from './project-secret-store.ts'

/** One version of a secret, sealed (13 §8.2). */
export interface SealedSecretRow {
    id: string
    name: string
    version: number
    ciphertext: string
    wrappedDek: string
    kekId: string
    fingerprint: string
}

/** What may be shown of a secret: never its value. */
export interface SecretMeta {
    /** Kept across versions: a new value is a new version of the same secret. */
    id: string
    name: string
    version: number
    fingerprint: string
    updatedAt: Date
}

/** What names `detail`, kept with it: a server that knows nothing of the column writes the detail alone. */
export function storedWords(detail: string | null, words: unknown): string | null {
    return words ? JSON.stringify({ detail, words }) : null
}

/** What is stored for `detail`: nothing where the detail is another by now, or where this is not JSON. */
export function readWords(stored: string | null, detail: string | null): unknown {
    try {
        const kept = stored === null ? null : (JSON.parse(stored) as { detail?: unknown; words?: unknown })

        return kept && detail !== null && kept.detail === detail ? (kept.words ?? null) : null
    } catch {
        return null
    }
}

export interface ConnectionRow extends ConnectionLimits {
    id: string
    orgId: string
    kind: string
    name: string
    config: Record<string, unknown>
    status: ConnectionStatus
    statusDetail: string | null
    /** What names the sentences of `statusDetail`, as it was given; null where nothing does. */
    statusWords?: unknown
    connectorVersion: string
    lastCheckedAt: Date | null
    createdBy: string | null
    rowVersion: number
    createdAt: Date
    updatedAt: Date
    /** By name. */
    secrets: SecretMeta[]
}

/** What a request from a platform is checked and answered with: no secrets, not even their names. */
export type InboundConnection = Pick<
    ConnectionRow,
    'id' | 'orgId' | 'kind' | 'name' | 'config' | 'status' | 'rowVersion'
>

export const pickInbound = (row: InboundConnection): InboundConnection => ({
    id: row.id,
    orgId: row.orgId,
    kind: row.kind,
    name: row.name,
    config: row.config,
    status: row.status,
    rowVersion: row.rowVersion
})

/** Its limits default to none: every project, and any environment. */
export interface NewConnection extends Partial<ConnectionLimits> {
    id: string
    orgId: string
    kind: string
    name: string
    config: Record<string, unknown>
    connectorVersion: string
    createdBy: string
    now: Date
    /** Each sealed for its own id, version 1. */
    secrets: SealedSecretRow[]
}

/**
 * Whether a change moves the address secrets are sent to: what projects keep for the connection goes with it.
 * `confirmed` is how many values the writer was told would go, 0 when told of none: while there are any, and
 * another number of them, nothing is written.
 */
export type AddressMove = false | { confirmed: number }

/** A limit left out stays as it is. */
interface ConnectionChange extends Partial<ConnectionLimits> {
    id: string
    /** The row version read: another write since, and this one changes nothing. */
    expectedRowVersion: number
    name?: string
    /** New secrets (version 1) and new versions of existing ones, sealed for that id and version. */
    put?: SealedSecretRow[]
    /** Secrets to remove, by name. */
    remove?: string[]
    by: string
    now: Date
}

/** New settings always come with whether they move the address. */
export type ConnectionUpdate = ConnectionChange &
    (
        | { config: Record<string, unknown>; movesAddress: AddressMove }
        | { config?: undefined; movesAddress?: AddressMove }
    )

export interface ConnectionUpdateResult {
    status: 'updated' | 'not_found' | 'stale' | 'unconfirmed'
    /** The project values removed by this write; with `unconfirmed`, those it would remove. */
    projectSecrets: ProjectSecretRemoval[]
}
export interface ConnectionDeleteResult {
    status: 'deleted' | 'not_found' | 'in_use'
    /** The project values removed with the connection. */
    projectSecrets: ProjectSecretRemoval[]
}

/** Whether an update changes what a test checked: its config or secrets. */
export const untested = (update: Pick<ConnectionUpdate, 'config' | 'put' | 'remove'>) =>
    update.config !== undefined || (update.put?.length ?? 0) > 0 || (update.remove?.length ?? 0) > 0

/**
 * The projects a stored list names. Only no value at all is every project: anything that is not a list of
 * ids names none, so that a row that cannot be read allows no use.
 */
export function readProjectIds(stored: string | null): string[] | null {
    if (stored === null) return null

    let list: unknown
    try {
        list = JSON.parse(stored)
    } catch {
        return []
    }

    return Array.isArray(list) && list.every((id) => typeof id === 'string') ? list : []
}

/** A list as it is kept: ids in the small form, each once. Null and left out stay as they are. */
export const keptProjectIds = (ids: readonly string[] | null | undefined) =>
    ids && [...new Set(ids.map(sameId))]

/** The scope a connection's secrets are kept under (D-10.15). */
export const connectionScope = (connectionId: string) => `connection:${connectionId}`

/** A secret of a name as it is kept, with the version of the connection at the same moment. */
export interface KeptSecret {
    connectionRowVersion: number
    /** Null when none of the name is kept. */
    secret: SealedSecretRow | null
}

export interface ConnectionStore {
    /** By name. */
    listConnections(scope: OrgScope): Promise<ConnectionRow[]>
    getConnection(scope: OrgScope, id: string): Promise<ConnectionRow | undefined>
    /** The ids of the projects that keep a secret value for this connection, each once, in no order. */
    projectsKeeping(scope: OrgScope, id: string): Promise<string[]>
    /**
     * By id alone, for `/hooks/{connectionId}`: the address names the connection, and nothing is known of
     * its organization until it is read. Nothing else may read a connection without one.
     */
    getInboundConnection(id: string): Promise<InboundConnection | undefined>
    /** What a configuration is checked against: no settings and no secrets. */
    listConnectionKinds(
        scope: OrgScope
    ): Promise<Array<Pick<ConnectionRow, 'id' | 'kind' | 'name' | 'projectIds' | 'protectedOnly'>>>
    /** Throws a name clash (isConnectionNameClash) when the organization has a connection of that name. */
    createConnection(connection: NewConnection): Promise<void>
    /**
     * Throws a name clash when renamed to a name another connection has. A change of config or secrets puts
     * the status back to `pending` (but `disabled`): the last test was about what the connection held.
     */
    updateConnection(scope: OrgScope, update: ConnectionUpdate): Promise<ConnectionUpdateResult>
    /**
     * The connection, its secrets and what projects keep for it, unless a published revision uses it
     * (`in_use`): the check and the delete are one statement, so a usage recorded before it is never left
     * pointing at nothing.
     */
    deleteConnection(scope: OrgScope, id: string): Promise<ConnectionDeleteResult>
    /**
     * What a test of the connection as it stood at `rowVersion` found (11 §5.2). Not an edit: the row version
     * stays, so a test never makes someone's change stale. False, and nothing recorded, when the connection
     * changed since (the result is about what it was), is turned off, or is not there.
     */
    recordConnectionStatus(
        scope: OrgScope,
        id: string,
        result: {
            rowVersion: number
            status: ConnectionStatus
            detail: string | null
            /** Names the sentences of `detail`: kept as JSON, and never read by the store. */
            words?: unknown
            checkedAt: Date
        }
    ): Promise<boolean>
    /**
     * Connections of every organization that are due a health check (11 D-11.16): of these kinds, not turned
     * off, never checked or last checked before `before`, and without an open job whose dedupe key is
     * `{prefix}{id}{suffix}` (one already queued, which a scan does not count). Longest unchecked first.
     */
    connectionsToCheck(query: {
        before: Date
        kinds: readonly string[]
        limit: number
        unlessQueued: { prefix: string; suffix: string }
    }): Promise<Array<{ id: string; orgId: string; rowVersion: number }>>
    /**
     * A connection's secret, sealed, for the code that opens it to use it, read in one statement with the
     * connection's version: whoever sends it checks that its address is of that version. Undefined when
     * there is no such connection.
     */
    readConnectionSecret(scope: OrgScope, connectionId: string, name: string): Promise<KeptSecret | undefined>
    /** Every key that wrapped a stored secret: each must be configured, or the server does not start (13 §8.4). */
    secretKekIds(): Promise<string[]>
}

/** A write refused because the organization already has a connection of that name. */
export function isConnectionNameClash(error: unknown): boolean {
    let current = error

    for (let depth = 0; current && depth < 5; depth++) {
        const {
            message = '',
            constraint,
            cause
        } = current as { message?: string; constraint?: string; cause?: unknown }

        if (
            constraint === 'connection_org_name' ||
            /connection_org_name|connection\.org_id, connection\.name/.test(message)
        ) {
            return true
        }

        current = cause
    }

    return false
}
