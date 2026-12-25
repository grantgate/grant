// SPDX-License-Identifier: Apache-2.0
// ConnectionStore on Postgres (.plan/10 §6.1, §6.2). An update is one transaction: the connection row first,
// only when its row version is the one read, and the secret writes only when that row was written. Ids are
// uuid columns: anything else is not found, as on SQLite and D1.

import type { ConnectionStatus } from '@grantgate/config-model'
import type { OrgScope } from '@grantgate/core'
import { and, asc, eq, inArray, isNull, lt, ne, notExists, or, sql } from 'drizzle-orm'
import { isMissingConnection, isUuid, sameId } from './config-store.ts'
import {
    type ConnectionRow,
    type ConnectionStore,
    type ConnectionUpdate,
    connectionScope,
    type NewConnection,
    pickInbound,
    type SealedSecretRow,
    type SecretMeta,
    untested
} from './connection-store.ts'
import type { PgDb, Tx } from './pg-store.ts'
import { connection, projectConnectionUsage, secret } from './schema/pg.ts'

type Row = typeof connection.$inferSelect

const toRow = ({ opToken: _token, ...row }: Row, secrets: SecretMeta[]): ConnectionRow => ({
    ...row,
    config: row.config as Record<string, unknown>,
    status: row.status as ConnectionStatus,
    secrets
})

const secretValues = (orgId: string, connectionId: string, item: SealedSecretRow, by: string, at: Date) => ({
    ...item,
    orgId,
    scope: connectionScope(connectionId),
    createdBy: by,
    createdAt: at,
    updatedBy: by,
    updatedAt: at
})

export function createPgConnectionStore(db: PgDb): ConnectionStore {
    /** The secrets of these connections, by scope, each list by name. */
    async function secretsOf(orgId: string, ids: string[]) {
        const byScope = new Map<string, SecretMeta[]>()

        if (ids.length === 0) {
            return byScope
        }

        const rows = await db
            .select({
                scope: secret.scope,
                id: secret.id,
                name: secret.name,
                version: secret.version,
                fingerprint: secret.fingerprint,
                updatedAt: secret.updatedAt
            })
            .from(secret)
            .where(and(eq(secret.orgId, orgId), inArray(secret.scope, ids.map(connectionScope))))
            .orderBy(asc(secret.name))

        for (const { scope, ...meta } of rows) {
            byScope.set(scope, [...(byScope.get(scope) ?? []), meta])
        }

        return byScope
    }

    async function getConnection(scope: OrgScope, given: string) {
        if (!isUuid(scope.orgId) || !isUuid(given)) {
            return undefined
        }

        const id = sameId(given)

        const [row] = await db
            .select()
            .from(connection)
            .where(and(eq(connection.orgId, scope.orgId), eq(connection.id, id)))
            .limit(1)

        return row && toRow(row, (await secretsOf(scope.orgId, [row.id])).get(connectionScope(row.id)) ?? [])
    }

    async function putSecret(tx: Tx, orgId: string, id: string, item: SealedSecretRow, by: string, at: Date) {
        if (item.version === 1) {
            await tx.insert(secret).values(secretValues(orgId, id, item, by, at))

            return
        }

        await tx
            .update(secret)
            .set({
                ciphertext: item.ciphertext,
                wrappedDek: item.wrappedDek,
                kekId: item.kekId,
                version: item.version,
                fingerprint: item.fingerprint,
                updatedBy: by,
                updatedAt: at
            })
            .where(
                and(
                    eq(secret.id, item.id),
                    eq(secret.orgId, orgId),
                    eq(secret.scope, connectionScope(id)),
                    eq(secret.version, item.version - 1)
                )
            )
    }

    return {
        async listConnections(scope: OrgScope) {
            if (!isUuid(scope.orgId)) {
                return []
            }

            const rows = await db
                .select()
                .from(connection)
                .where(eq(connection.orgId, scope.orgId))
                .orderBy(asc(connection.name))
            const secrets = await secretsOf(
                scope.orgId,
                rows.map((row) => row.id)
            )

            return rows.map((row) => toRow(row, secrets.get(connectionScope(row.id)) ?? []))
        },

        getConnection,

        async getInboundConnection(given: string) {
            if (!isUuid(given)) {
                return undefined
            }

            const [row] = await db
                .select()
                .from(connection)
                .where(eq(connection.id, sameId(given)))
                .limit(1)

            return row && pickInbound(toRow(row, []))
        },

        async listConnectionKinds(scope: OrgScope) {
            if (!isUuid(scope.orgId)) {
                return []
            }

            return db
                .select({ id: connection.id, kind: connection.kind })
                .from(connection)
                .where(eq(connection.orgId, scope.orgId))
                .orderBy(asc(connection.name))
        },

        async createConnection(input: NewConnection) {
            await db.transaction(async (tx) => {
                await tx.insert(connection).values({
                    id: input.id,
                    orgId: input.orgId,
                    kind: input.kind,
                    name: input.name,
                    config: input.config,
                    connectorVersion: input.connectorVersion,
                    createdBy: input.createdBy,
                    createdAt: input.now,
                    updatedAt: input.now
                })

                if (input.secrets.length > 0) {
                    await tx
                        .insert(secret)
                        .values(
                            input.secrets.map((item) =>
                                secretValues(input.orgId, input.id, item, input.createdBy, input.now)
                            )
                        )
                }
            })
        },

        async updateConnection(scope: OrgScope, update: ConnectionUpdate) {
            if (!isUuid(scope.orgId) || !isUuid(update.id)) {
                return 'not_found' as const
            }

            const orgId = sameId(scope.orgId)
            // Secrets are kept under the id as stored, in lower case: a scope is compared as text.
            const id = sameId(update.id)
            const written = await db.transaction(async (tx) => {
                const [row] = await tx
                    .update(connection)
                    .set({
                        name: update.name,
                        config: update.config,
                        ...(untested(update) && {
                            status: sql`CASE WHEN ${connection.status} = 'disabled' THEN ${connection.status} ELSE 'pending' END`,
                            statusDetail: null,
                            lastCheckedAt: null
                        }),
                        rowVersion: sql`${connection.rowVersion} + 1`,
                        updatedAt: update.now
                    })
                    .where(
                        and(
                            eq(connection.orgId, orgId),
                            eq(connection.id, id),
                            eq(connection.rowVersion, update.expectedRowVersion)
                        )
                    )
                    .returning({ id: connection.id })

                if (!row) {
                    return false
                }

                if (update.remove?.length) {
                    await tx
                        .delete(secret)
                        .where(
                            and(
                                eq(secret.orgId, orgId),
                                eq(secret.scope, connectionScope(id)),
                                inArray(secret.name, update.remove)
                            )
                        )
                }

                for (const item of update.put ?? []) {
                    await putSecret(tx, orgId, id, item, update.by, update.now)
                }

                return true
            })

            if (written) {
                return 'updated' as const
            }

            return (await getConnection(scope, id)) ? ('stale' as const) : ('not_found' as const)
        },

        async deleteConnection(scope: OrgScope, given: string) {
            if (!isUuid(scope.orgId) || !isUuid(given)) {
                return 'not_found' as const
            }

            const orgId = sameId(scope.orgId)
            // Secrets are kept under the id as stored, in lower case: a scope is compared as text.
            const id = sameId(given)
            let deleted: boolean

            try {
                deleted = await db.transaction(async (tx) => {
                    const [row] = await tx
                        .delete(connection)
                        .where(
                            and(
                                eq(connection.orgId, orgId),
                                eq(connection.id, id),
                                notExists(
                                    tx
                                        .select({ one: sql`1` })
                                        .from(projectConnectionUsage)
                                        .where(
                                            and(
                                                eq(projectConnectionUsage.orgId, orgId),
                                                eq(projectConnectionUsage.connectionId, id)
                                            )
                                        )
                                )
                            )
                        )
                        .returning({ id: connection.id })

                    if (!row) {
                        return false
                    }

                    await tx
                        .delete(secret)
                        .where(and(eq(secret.orgId, orgId), eq(secret.scope, connectionScope(id))))

                    return true
                })
            } catch (error) {
                // A publish recorded a usage of it while this delete waited on the row.
                if (isMissingConnection(error)) {
                    return 'in_use' as const
                }
                throw error
            }

            if (deleted) {
                return 'deleted' as const
            }

            return (await getConnection(scope, id)) ? ('in_use' as const) : ('not_found' as const)
        },

        async recordConnectionStatus(scope: OrgScope, id: string, { rowVersion, status, detail, checkedAt }) {
            if (!isUuid(scope.orgId) || !isUuid(id)) {
                return false
            }

            const updated = await db
                .update(connection)
                .set({ status, statusDetail: detail, lastCheckedAt: checkedAt })
                .where(
                    and(
                        eq(connection.orgId, scope.orgId),
                        eq(connection.id, id),
                        eq(connection.rowVersion, rowVersion),
                        ne(connection.status, 'disabled')
                    )
                )
                .returning({ id: connection.id })

            return updated.length === 1
        },

        async connectionsToCheck({ before, kinds, limit, unlessQueued }) {
            if (kinds.length === 0) {
                return []
            }

            return db
                .select({ id: connection.id, orgId: connection.orgId, rowVersion: connection.rowVersion })
                .from(connection)
                .where(
                    and(
                        inArray(connection.kind, [...kinds]),
                        ne(connection.status, 'disabled'),
                        or(isNull(connection.lastCheckedAt), lt(connection.lastCheckedAt, before)),
                        sql`NOT EXISTS (SELECT 1 FROM job WHERE job.status IN ('pending', 'running')
                            AND job.dedupe_key = ${unlessQueued.prefix}::text || ${connection.id}::text || ${unlessQueued.suffix}::text)`
                    )
                )
                .orderBy(sql`${connection.lastCheckedAt} ASC NULLS FIRST`, asc(connection.id))
                .limit(limit)
        },

        async readConnectionSecret(scope: OrgScope, given: string, name: string) {
            if (!isUuid(scope.orgId) || !isUuid(given)) {
                return undefined
            }

            const connectionId = sameId(given)

            const [row] = await db
                .select({
                    id: secret.id,
                    name: secret.name,
                    version: secret.version,
                    ciphertext: secret.ciphertext,
                    wrappedDek: secret.wrappedDek,
                    kekId: secret.kekId,
                    fingerprint: secret.fingerprint
                })
                .from(secret)
                .where(
                    and(
                        eq(secret.orgId, scope.orgId),
                        eq(secret.scope, connectionScope(connectionId)),
                        eq(secret.name, name)
                    )
                )
                .limit(1)

            return row
        },

        async secretKekIds() {
            const rows = await db
                .selectDistinct({ kekId: secret.kekId })
                .from(secret)
                .orderBy(asc(secret.kekId))

            return rows.map((row) => row.kekId)
        }
    }
}
