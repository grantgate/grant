// SPDX-License-Identifier: Apache-2.0
// Which secret names a value is kept of for a project, by connection: what publishing warns by (CFG-208).

import type { ConnectionStore, ProjectSecretStore } from '@grantgate/db'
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
