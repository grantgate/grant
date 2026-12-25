// SPDX-License-Identifier: Apache-2.0
// ConnectionStore on SQLite, shared by better-sqlite3 and D1 (.plan/10 §6.1, §6.2). An update is one atomic
// group: the connection row first, tagged with a fresh op_token when its row version is the one read, then
// every secret write guarded by that token, so an update made from an older read writes nothing at all.
// Nothing here may import Node APIs: the D1 entry bundles this file for Workers.

import type { ConnectionStatus } from '@grantgate/config-model'
import type { OrgScope } from '@grantgate/core'
import { and, asc, eq, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm'
import { sameId } from './config-store.ts'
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
import { connection, secret } from './schema/sqlite.ts'
import { iso, type SqliteDriver, type Statement } from './sqlite-store.ts'

type Row = typeof connection.$inferSelect

const toRow = (row: Row, secrets: SecretMeta[]): ConnectionRow => ({
    id: row.id,
    orgId: row.orgId,
    kind: row.kind,
    name: row.name,
    config: JSON.parse(row.config) as Record<string, unknown>,
    status: row.status as ConnectionStatus,
    statusDetail: row.statusDetail,
    connectorVersion: row.connectorVersion,
    lastCheckedAt: row.lastCheckedAt === null ? null : new Date(row.lastCheckedAt),
    createdBy: row.createdBy,
    rowVersion: row.rowVersion,
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
    secrets
})

/** True only inside the atomic group of the update that wrote this token. */
const ownedBy = (id: string, token: string) =>
    sql`EXISTS (SELECT 1 FROM connection WHERE id = ${id} AND op_token = ${token})`

export function createSqliteConnectionStore(driver: SqliteDriver): ConnectionStore {
    const { db } = driver

    /** The secrets of these connections, by connection, each list by name. */
    async function secretsOf(orgId: string, ids: string[]) {
        const bySecretScope = new Map<string, SecretMeta[]>()

        if (ids.length === 0) {
            return bySecretScope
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

        for (const row of rows) {
            bySecretScope.set(row.scope, [
                ...(bySecretScope.get(row.scope) ?? []),
                {
                    id: row.id,
                    name: row.name,
                    version: row.version,
                    fingerprint: row.fingerprint,
                    updatedAt: new Date(row.updatedAt)
                }
            ])
        }

        return bySecretScope
    }

    async function listConnections(scope: OrgScope) {
        const orgId = sameId(scope.orgId)
        const rows = await db
            .select()
            .from(connection)
            .where(eq(connection.orgId, orgId))
            .orderBy(asc(connection.name))
        const secrets = await secretsOf(
            orgId,
            rows.map((row) => row.id)
        )

        return rows.map((row) => toRow(row, secrets.get(connectionScope(row.id)) ?? []))
    }

    async function getConnection(scope: OrgScope, id: string) {
        const orgId = sameId(scope.orgId)
        const [row] = await db
            .select()
            .from(connection)
            .where(and(eq(connection.orgId, orgId), eq(connection.id, sameId(id))))
            .limit(1)

        return row && toRow(row, (await secretsOf(orgId, [row.id])).get(connectionScope(row.id)) ?? [])
    }

    const insertSecret = (
        orgId: string,
        connectionId: string,
        item: SealedSecretRow,
        by: string,
        at: string
    ) =>
        sql`
            INSERT INTO secret (id, org_id, scope, name, ciphertext, wrapped_dek, kek_id, version, fingerprint,
                                created_by, created_at, updated_by, updated_at)
            VALUES (${item.id}, ${orgId}, ${connectionScope(connectionId)}, ${item.name}, ${item.ciphertext},
                    ${item.wrappedDek}, ${item.kekId}, ${item.version}, ${item.fingerprint}, ${by}, ${at}, ${by}, ${at})`

    return {
        listConnections,
        getConnection,

        async getInboundConnection(id: string) {
            const [row] = await db
                .select()
                .from(connection)
                .where(eq(connection.id, sameId(id)))
                .limit(1)

            return row && pickInbound(toRow(row, []))
        },

        async listConnectionKinds(scope: OrgScope) {
            return db
                .select({ id: connection.id, kind: connection.kind })
                .from(connection)
                .where(eq(connection.orgId, sameId(scope.orgId)))
                .orderBy(asc(connection.name))
        },

        async createConnection(input: NewConnection) {
            const at = iso(input.now)

            await driver.atomic([
                (db) =>
                    db.insert(connection).values({
                        id: input.id,
                        orgId: input.orgId,
                        kind: input.kind,
                        name: input.name,
                        config: JSON.stringify(input.config),
                        connectorVersion: input.connectorVersion,
                        createdBy: input.createdBy,
                        createdAt: at,
                        updatedAt: at
                    }),
                ...input.secrets.map(
                    (item): Statement =>
                        (db) =>
                            db.run(insertSecret(input.orgId, input.id, item, input.createdBy, at))
                )
            ])
        },

        async updateConnection(scope: OrgScope, update: ConnectionUpdate) {
            const orgId = sameId(scope.orgId)
            const id = sameId(update.id)
            const at = iso(update.now)
            const token = crypto.randomUUID()
            const owned = ownedBy(id, token)
            const [changed] = await driver.atomic([
                (db) =>
                    db.run(sql`
                        UPDATE connection
                        SET name = ${update.name ?? sql`name`},
                            config = ${update.config === undefined ? sql`config` : JSON.stringify(update.config)},
                            ${
                                untested(update)
                                    ? sql`status = CASE WHEN status = 'disabled' THEN status ELSE 'pending' END,
                                          status_detail = NULL, last_checked_at = NULL,`
                                    : sql``
                            }
                            row_version = row_version + 1, op_token = ${token}, updated_at = ${at}
                        WHERE id = ${id} AND org_id = ${orgId} AND row_version = ${update.expectedRowVersion}`),
                ...(update.remove ?? []).map(
                    (name): Statement =>
                        (db) =>
                            db.run(sql`
                                DELETE FROM secret
                                WHERE org_id = ${orgId} AND scope = ${connectionScope(id)} AND name = ${name} AND ${owned}`)
                ),
                ...(update.put ?? []).map(
                    (item): Statement =>
                        (db) =>
                            db.run(
                                item.version === 1
                                    ? sql`
                                        INSERT INTO secret (id, org_id, scope, name, ciphertext, wrapped_dek, kek_id, version,
                                                            fingerprint, created_by, created_at, updated_by, updated_at)
                                        SELECT ${item.id}, ${orgId}, ${connectionScope(id)}, ${item.name}, ${item.ciphertext},
                                               ${item.wrappedDek}, ${item.kekId}, 1, ${item.fingerprint}, ${update.by}, ${at},
                                               ${update.by}, ${at}
                                        WHERE ${owned}`
                                    : sql`
                                        UPDATE secret
                                        SET ciphertext = ${item.ciphertext}, wrapped_dek = ${item.wrappedDek},
                                            kek_id = ${item.kekId}, version = ${item.version}, fingerprint = ${item.fingerprint},
                                            updated_by = ${update.by}, updated_at = ${at}
                                        WHERE id = ${item.id} AND org_id = ${orgId} AND scope = ${connectionScope(id)}
                                              AND version = ${item.version - 1} AND ${owned}`
                            )
                )
            ])

            if (changed === 1) {
                return 'updated' as const
            }

            return (await getConnection(scope, id)) ? ('stale' as const) : ('not_found' as const)
        },

        async deleteConnection(scope: OrgScope, id: string) {
            const orgId = sameId(scope.orgId)
            const target = sameId(id)
            const [deleted] = await driver.atomic([
                (db) =>
                    db.run(sql`
                        DELETE FROM connection
                        WHERE org_id = ${orgId} AND id = ${target}
                              AND NOT EXISTS (
                                  SELECT 1 FROM project_connection_usage
                                  WHERE org_id = ${orgId} AND connection_id = ${target}
                              )`),
                // Only once the connection is gone: one still in use keeps its secrets.
                (db) =>
                    db.run(sql`
                        DELETE FROM secret
                        WHERE org_id = ${orgId} AND scope = ${connectionScope(target)}
                              AND NOT EXISTS (SELECT 1 FROM connection WHERE id = ${target})`)
            ])

            if (deleted === 1) {
                return 'deleted' as const
            }

            return (await getConnection(scope, target)) ? ('in_use' as const) : ('not_found' as const)
        },

        async recordConnectionStatus(scope: OrgScope, id: string, { rowVersion, status, detail, checkedAt }) {
            const [changed] = await driver.atomic([
                (db) =>
                    db.run(sql`
                        UPDATE connection SET status = ${status}, status_detail = ${detail}, last_checked_at = ${iso(checkedAt)}
                        WHERE org_id = ${sameId(scope.orgId)} AND id = ${sameId(id)} AND row_version = ${rowVersion}
                              AND status <> 'disabled'`)
            ])

            return changed === 1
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
                        or(isNull(connection.lastCheckedAt), lt(connection.lastCheckedAt, iso(before))),
                        sql`NOT EXISTS (SELECT 1 FROM job WHERE job.status IN ('pending', 'running')
                            AND job.dedupe_key = ${unlessQueued.prefix} || ${connection.id} || ${unlessQueued.suffix})`
                    )
                )
                .orderBy(sql`${connection.lastCheckedAt} ASC NULLS FIRST`, asc(connection.id))
                .limit(limit)
        },

        async readConnectionSecret(scope: OrgScope, connectionId: string, name: string) {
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
                        eq(secret.orgId, sameId(scope.orgId)),
                        eq(secret.scope, connectionScope(sameId(connectionId))),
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
