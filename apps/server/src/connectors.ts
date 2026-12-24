// SPDX-License-Identifier: Apache-2.0
// The connectors this server offers (.plan/11 §2), read from their manifests: which kinds of connection an
// organization may create, and what each kind can be used as when a project's configuration is checked.
// A connector joins here once it has a module that does something with a connection. The manual checklist
// needs no connection, so it is not offered.

import type { OrgConnection } from '@grantgate/config-model'
import { github } from '@grantgate/connector-github'
import { googleChat } from '@grantgate/connector-google-chat'
import { http } from '@grantgate/connector-http'
import type { ConnectorManifest, ConnectorModule } from '@grantgate/connector-sdk'
import type { ConnectionStore } from '@grantgate/db'

export type ConnectorRegistry = ReadonlyMap<string, ConnectorManifest>

export const registryOf = (manifests: readonly ConnectorManifest[]): ConnectorRegistry =>
    new Map(manifests.map((manifest) => [manifest.id, manifest]))

/** The connectors themselves, by kind: what tests a connection and, later, runs and posts with it. */
export const MODULES: ReadonlyMap<string, ConnectorModule> = new Map(
    [github, googleChat, http].map((module) => [module.manifest.id, module])
)

export const CONNECTORS: ConnectorRegistry = registryOf(
    [...MODULES.values()].map((module) => module.manifest)
)

/**
 * What a connection of this kind can be used as. A kind no longer offered (its connector was removed) can be
 * used as nothing: the configuration that names it says so (CFG-201), and it is not mistaken for missing.
 */
export function orgConnectionOf(kind: string, registry: ConnectorRegistry): OrgConnection {
    const manifest = registry.get(kind)

    return {
        kind,
        capabilities: manifest?.capabilities ?? [],
        executorKinds: manifest?.executors?.map((executor) => executor.kind) ?? [],
        offered: manifest !== undefined
    }
}

/** An organization's connections by id, as a project's configuration is checked against them. */
export type OrgConnections = (orgId: string) => Promise<ReadonlyMap<string, OrgConnection>>

export const orgConnections =
    (
        store: Pick<ConnectionStore, 'listConnectionKinds'>,
        registry: ConnectorRegistry = CONNECTORS
    ): OrgConnections =>
    async (orgId) =>
        new Map(
            (await store.listConnectionKinds({ orgId })).map((row) => [
                row.id,
                orgConnectionOf(row.kind, registry)
            ])
        )
