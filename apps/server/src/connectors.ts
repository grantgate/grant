// SPDX-License-Identifier: Apache-2.0
// The connectors this server offers (.plan/11 §2), read from their manifests: which kinds of connection an
// organization may create, and what each kind can be used as when a project's configuration is checked.
// A connector joins here once it has a module that does something with a connection. The manual checklist
// needs no connection, so it is not offered: only its settings check is taken from it.

import type { ExecutorKind, OrgConnection } from '@grantgate/config-model'
import { github } from '@grantgate/connector-github'
import { googleChat } from '@grantgate/connector-google-chat'
import { http } from '@grantgate/connector-http'
import { validators as checklistValidators } from '@grantgate/connector-manual'
import {
    type ConnectorManifest,
    type ConnectorModule,
    classNameOf,
    type ExecutorValidator,
    type Snippet,
    type SnippetInput
} from '@grantgate/connector-sdk'
import type { ExecutorChecks } from '@grantgate/core'
import type { ConnectionStore } from '@grantgate/db'
import { consoleLog, type ErrorLog } from './app-error.ts'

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

let checkLog: ErrorLog = consoleLog

/** Where a check that throws is logged: Grant's logger, once there is one. */
export const logExecutorChecksTo = (log: ErrorLog) => {
    checkLog = log
}

/**
 * Core answers a check that throws with CFG-502 and keeps nothing of what was thrown, so the operator's trace
 * is left here: the class name only, as a message may quote the settings.
 */
const traced =
    (kind: string, check: ExecutorValidator): ExecutorValidator =>
    (input) => {
        try {
            return check(input)
        } catch (error) {
            checkLog.error({ kind, errorName: classNameOf(error) }, 'an executor settings check failed')
            throw error
        }
    }

export const executorChecks = (modules: Iterable<Pick<ConnectorModule, 'validators'>>): ExecutorChecks =>
    new Map(
        [...modules].flatMap((module) =>
            (Object.entries(module.validators ?? {}) as [ExecutorKind, ExecutorValidator][]).map(
                ([kind, check]) => [kind, traced(kind, check)] as const
            )
        )
    )

/** The kinds whose connector writes a snippet for an action. */
export const EXECUTOR_SNIPPETS: ExecutorSnippets = new Map(
    [...MODULES.values()].flatMap((module) => Object.entries(module.snippets ?? {}))
)

export type ExecutorSnippets = ReadonlyMap<string, (input: SnippetInput) => Snippet>

/**
 * What the connectors check of an action's settings (CFG-502). A kind none of them checks is checked by the
 * configuration model alone.
 */
export const EXECUTOR_CHECKS = executorChecks([...MODULES.values(), { validators: checklistValidators }])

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
