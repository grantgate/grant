// SPDX-License-Identifier: Apache-2.0
// What publishing is told of the secrets kept for a project, by connection: the names there is a value of
// (CFG-208), and what may be said of the project's own values (CFG-719).

import type { OwnSecret } from '@grantgate/core'
import type { ConnectionStore, ProjectSecretStore, RunReadStore } from '@grantgate/db'
import { said } from '@grantgate/words'
import { accountName } from './account-name.ts'
import { keepsProjectSecrets } from './connection-form.ts'
import { CONNECTORS, type ConnectorRegistry } from './connectors.ts'

export type KeptSecretNames = (
    orgId: string,
    projectId: string
) => Promise<ReadonlyMap<string, ReadonlySet<string>>>

/**
 * The connection's own names, and the project's where the connector takes those. Only connections of a kind
 * that takes secrets of any name are told of.
 */
export const keptSecretNames =
    (
        store: Pick<ConnectionStore, 'listConnections'> & Pick<ProjectSecretStore, 'listProjectSecrets'>,
        registry: ConnectorRegistry = CONNECTORS
    ): KeptSecretNames =>
    async (orgId, projectId) => {
        const connections = await store.listConnections({ orgId })
        const own = await store.listProjectSecrets({ orgId }, projectId)

        return new Map(
            connections.flatMap((connection) => {
                const manifest = registry.get(connection.kind)
                if (!manifest?.connection?.otherSecrets) return []
                const theirs = keepsProjectSecrets(manifest)
                    ? own.filter((each) => each.connectionId === connection.id)
                    : []
                const names = new Set([...connection.secrets, ...theirs].map(({ name }) => name))

                return [[connection.id, names] as const]
            })
        )
    }

/** `addresses` is whether whoever is to be told may see addresses in the project. */
export type OwnSecretValues = (
    orgId: string,
    projectId: string,
    addresses: boolean
) => Promise<ReadonlyMap<string, ReadonlyMap<string, OwnSecret>>>

type Identity = Awaited<ReturnType<RunReadStore['listUserIdentities']>>[number]

/** What “set it on …” begins with; undefined where nothing names the account. */
function whoSet(identity: Identity | undefined, addresses: boolean): OwnSecret['setBy'] {
    const { name, email } = accountName(identity, addresses)

    if (name && email) {
        return said('setter.email_name', {
            params: { email, name },
            message: `The account ${email}, which calls itself “${name}”,`
        })
    }
    if (name) {
        return said('setter.name', { params: { name }, message: `An account that calls itself “${name}”` })
    }
    if (email) return said('setter.email', { params: { email }, message: `The account ${email}` })

    return identity && said('setter.no_name', { message: 'An account with no name' })
}

/** The values the project keeps of its own: who set each and when, and its fingerprint. Never a value. */
export const ownSecretValues =
    (
        store: Pick<ConnectionStore, 'listConnections'> &
            Pick<ProjectSecretStore, 'listProjectSecrets'> &
            Pick<RunReadStore, 'listUserIdentities'>,
        registry: ConnectorRegistry = CONNECTORS
    ): OwnSecretValues =>
    async (orgId, projectId, addresses) => {
        const own = await store.listProjectSecrets({ orgId }, projectId)
        if (own.length === 0) return new Map()

        const connections = await store.listConnections({ orgId })
        const writers = await store.listUserIdentities(own.flatMap(({ updatedBy }) => updatedBy ?? []))
        const names = new Map(writers.map((writer) => [writer.id, whoSet(writer, addresses)]))

        return new Map(
            connections.flatMap((connection) => {
                const manifest = registry.get(connection.kind)
                if (!manifest || !keepsProjectSecrets(manifest)) return []

                const values = own
                    .filter((value) => value.connectionId === connection.id)
                    .map(({ name, updatedBy, updatedAt, fingerprint }) => {
                        const setBy = updatedBy ? names.get(updatedBy) : undefined
                        const said = { connection: connection.name, setBy, setAt: updatedAt, fingerprint }

                        return [name, said] as const
                    })

                return [[connection.id, new Map(values)] as const]
            })
        )
    }
