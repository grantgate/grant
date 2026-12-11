// SPDX-License-Identifier: Apache-2.0
// A connection as its connector sees it (.plan/11 §5, 09 §5.1): the ConnectorContext the composition root
// builds for one connection, with its secrets opened from the vault as they are asked for, every request
// through SafeFetch, and a per-process cache. Testing a connection runs its connector's test with it.

import {
    type Clock,
    type ConnectionInfo,
    type ConnectorContext,
    ConnectorError,
    type ConnectorModule,
    connectorCrypto,
    type HealthCheck,
    type Kv,
    type Logger,
    type SafeFetch
} from '@grantgate/connector-sdk'
import type { ConnectionStore } from '@grantgate/db'
import type { SecretVault } from './secret-vault.ts'

export interface ConnectorRuntimeOptions {
    store: Pick<ConnectionStore, 'readConnectionSecret'>
    vault: Pick<SecretVault, 'open'>
    http: SafeFetch
    /** GRANT_BASE_URL. */
    baseUrl: string
    clock: Clock
    log: Logger
    kv: Kv
}

/** The whole test, sign-ins and all, at most this long (13 §7.1 caps one request at 30 s). */
export const TEST_TIMEOUT_MS = 60_000

/** A per-process cache: tokens and the like, which a restart may lose (11 §5). */
export function memoryKv(clock: Clock): Kv {
    const entries = new Map<string, { value: unknown; until: number }>()

    return {
        async get<T>(key: string) {
            const entry = entries.get(key)

            if (!entry || entry.until <= clock.now().getTime()) {
                entries.delete(key)
                return undefined
            }

            return entry.value as T
        },
        async set(key, value, ttlSeconds) {
            entries.set(key, { value, until: clock.now().getTime() + ttlSeconds * 1000 })
        },
        async delete(key) {
            entries.delete(key)
        }
    }
}

export function connectorContext(
    options: ConnectorRuntimeOptions,
    connection: ConnectionInfo,
    signal: AbortSignal
): ConnectorContext {
    const read = async (name: string) => {
        const sealed = await options.store.readConnectionSecret(
            { orgId: connection.orgId },
            connection.id,
            name
        )

        return (
            sealed &&
            options.vault.open(
                { orgId: connection.orgId, secretId: sealed.id, version: sealed.version },
                sealed
            )
        )
    }

    return {
        connection,
        http: options.http,
        secrets: {
            async get(name) {
                const value = await read(name)

                if (value === undefined) {
                    throw new ConnectorError('auth_failed', `The connection has no secret ${name}.`, {
                        retryable: false,
                        sentToProvider: 'no',
                        hint: `Set ${name} on the connection’s page.`
                    })
                }

                return value
            },
            getOptional: read
        },
        kv: options.kv,
        log: options.log,
        clock: options.clock,
        crypto: connectorCrypto,
        signal,
        baseUrl: options.baseUrl,
        hookUrl: `${options.baseUrl}/hooks/${connection.id}`
    }
}

export interface TestResult {
    status: 'ok' | 'degraded' | 'error'
    /** The first problem found, for the connection list: a failure before a warning. */
    detail: string | null
    checks: HealthCheck[]
    checkedAt: Date
}

const said = (error: unknown) =>
    `${(error as Error).message} ${error instanceof ConnectorError ? (error.options.hint ?? '') : ''}`.trim()

/** Runs the connector's test, or undefined when it has none. A test that throws is a failed check. */
export async function testConnection(
    options: ConnectorRuntimeOptions,
    module: ConnectorModule | undefined,
    connection: ConnectionInfo
): Promise<TestResult | undefined> {
    if (!module?.test) {
        return undefined
    }

    let checks: HealthCheck[]

    try {
        checks = await module.test(
            connectorContext(options, connection, AbortSignal.timeout(TEST_TIMEOUT_MS))
        )
    } catch (error) {
        checks = [{ id: 'test', status: 'fail', message: `The test could not finish: ${said(error)}` }]
    }

    const failed = checks.find((check) => check.status === 'fail')
    const warned = checks.find((check) => check.status === 'warn')

    return {
        status: failed ? 'error' : warned ? 'degraded' : 'ok',
        detail: (failed ?? warned)?.message.slice(0, 500) ?? null,
        checks,
        checkedAt: options.clock.now()
    }
}
