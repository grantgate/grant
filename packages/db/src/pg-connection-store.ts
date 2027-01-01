// SPDX-License-Identifier: Apache-2.0
// ConnectionStore on Postgres (.plan/10 §6.1, §6.2). An update is one transaction: the connection row first,
// only when its row version is the one read, and the secret writes only when that row was written. Ids are
// uuid columns: anything else is not found, as on SQLite and D1.

import type { ConnectionStatus } from '@grantgate/config-model'
import type { OrgScope } from '@grantgate/core'
import { and, asc, eq, getColumns, inArray, isNull, like, lt, ne, notExists, or, sql } from 'drizzle-orm'
import { isMissingConnection, isUuid, sameId } from './config-store.ts'
import {
    type ConnectionRow,
    type ConnectionStore,
    type ConnectionUpdate,
    connectionScope,
    keptProjectIds,
    type NewConnection,
    pickInbound,
    readProjectIds,
    readWords,
    type SealedSecretRow,
    type SecretMeta,
    storedWords,
    untested
} from './connection-store.ts'
import type { PgDb, Tx } from './pg-store.ts'
import { projectScopeEnding, removalOf } from './project-secret-store.ts'
import { connection, projectConnectionUsage, secret } from './schema/pg.ts'

/** Every column, the list of projects as its text: a JSON `null` is not to be read as no value. */
const columns = { ...getColumns(connection), projectIds: sql<string | null>`${connection.projectIds}::text` }

type Row = Omit<typeof connection.$inferSelect, 'projectIds'> & { projectIds: string | null }

const toRow = ({ opToken: _token, ...row }: Row, secrets: SecretMeta[]): ConnectionRow => ({
    ...row,
    projectIds: readProjectIds(row.projectIds),
    statusWords: readWords(row.statusWords, row.statusDetail),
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

const removal = {
    scope: secret.scope,
    id: secret.id,
    name: secret.name,
    version: secret.version,
    fingerprint: secret.fingerprint
}

/** What every project keeps for a connection. The id must be a UUID: it is part of a pattern. */
const projectValues = (orgId: string, id: string) =>
    and(eq(secret.orgId, orgId), like(secret.scope, `project:%${projectScopeEnding(id)}`))

/** What a writer of project values committed while this one waited for the row is seen. */
const READ_COMMITTED = { isolationLevel: 'read committed' } as const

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
            .select(columns)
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
                .select(columns)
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
                .select(columns)
                .from(connection)
                .where(eq(connection.id, sameId(given)))
                .limit(1)

            return row && pickInbound(toRow(row, []))
        },

        async projectsKeeping(scope: OrgScope, id: string) {
            if (!isUuid(scope.orgId) || !isUuid(id)) {
                return []
            }

            const rows = await db
                .select({ scope: secret.scope })
                .from(secret)
                .where(projectValues(sameId(scope.orgId), sameId(id)))

            return [...new Set(rows.map(({ scope }) => scope.split(':')[1] as string))]
        },

        async listConnectionKinds(scope: OrgScope) {
            if (!isUuid(scope.orgId)) {
                return []
            }

            const rows = await db
                .select({
                    id: connection.id,
                    kind: connection.kind,
                    name: connection.name,
                    projectIds: columns.projectIds,
                    protectedOnly: connection.protectedOnly
                })
                .from(connection)
                .where(eq(connection.orgId, scope.orgId))
                .orderBy(asc(connection.name))

            return rows.map((row) => ({ ...row, projectIds: readProjectIds(row.projectIds) }))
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
                    projectIds: keptProjectIds(input.projectIds),
                    protectedOnly: input.protectedOnly,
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
                return { status: 'not_found' as const, projectSecrets: [] }
            }

            const orgId = sameId(scope.orgId)
            // Secrets are kept under the id as stored, in lower case: a scope is compared as text.
            const id = sameId(update.id)
            const moves = update.movesAddress
            const ofVersion = and(
                eq(connection.orgId, orgId),
                eq(connection.id, id),
                eq(connection.rowVersion, update.expectedRowVersion)
            )
            const written = await db.transaction(async (tx) => {
                const [held] = await tx
                    .select({ id: connection.id })
                    .from(connection)
                    .where(ofVersion)
                    .for('no key update')

                if (!held) {
                    return undefined
                }

                const projectSecrets = moves
                    ? (await tx.select(removal).from(secret).where(projectValues(orgId, id))).map(removalOf)
                    : []

                if (moves && projectSecrets.length > 0 && projectSecrets.length !== moves.confirmed) {
                    return { status: 'unconfirmed' as const, projectSecrets }
                }

                // What this delete took, not what was read above: one deleted meanwhile is not told twice.
                const removed = moves
                    ? await tx.delete(secret).where(projectValues(orgId, id)).returning(removal)
                    : []

                await tx
                    .update(connection)
                    .set({
                        name: update.name,
                        config: update.config,
                        projectIds: keptProjectIds(update.projectIds),
                        protectedOnly: update.protectedOnly,
                        ...(untested(update) && {
                            status: sql`CASE WHEN ${connection.status} = 'disabled' THEN ${connection.status} ELSE 'pending' END`,
                            statusDetail: null,
                            statusWords: null,
                            lastCheckedAt: null
                        }),
                        rowVersion: sql`${connection.rowVersion} + 1`,
                        updatedAt: update.now
                    })
                    .where(ofVersion)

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

                return { status: 'updated' as const, projectSecrets: removed.map(removalOf) }
            }, READ_COMMITTED)

            if (written) {
                return written
            }

            const found = await getConnection(scope, id)

            return { status: found ? ('stale' as const) : ('not_found' as const), projectSecrets: [] }
        },

        async deleteConnection(scope: OrgScope, given: string) {
            if (!isUuid(scope.orgId) || !isUuid(given)) {
                return { status: 'not_found' as const, projectSecrets: [] }
            }

            const orgId = sameId(scope.orgId)
            // Secrets are kept under the id as stored, in lower case: a scope is compared as text.
            const id = sameId(given)
            let removed: ReturnType<typeof removalOf>[] | undefined

            try {
                removed = await db.transaction(async (tx) => {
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
                        return undefined
                    }

                    await tx
                        .delete(secret)
                        .where(and(eq(secret.orgId, orgId), eq(secret.scope, connectionScope(id))))
                    const values = await tx.delete(secret).where(projectValues(orgId, id)).returning(removal)

                    return values.map(removalOf)
                }, READ_COMMITTED)
            } catch (error) {
                // A publish recorded a usage of it while this delete waited on the row.
                if (isMissingConnection(error)) {
                    return { status: 'in_use' as const, projectSecrets: [] }
                }
                throw error
            }

            if (removed) {
                return { status: 'deleted' as const, projectSecrets: removed }
            }

            const found = await getConnection(scope, id)

            return { status: found ? ('in_use' as const) : ('not_found' as const), projectSecrets: [] }
        },

        async recordConnectionStatus(scope: OrgScope, id: string, result) {
            const { rowVersion, status, detail, checkedAt } = result
            const words = storedWords(detail, result.words)

            if (!isUuid(scope.orgId) || !isUuid(id)) {
                return false
            }

            const updated = await db
                .update(connection)
                .set({ status, statusDetail: detail, statusWords: words, lastCheckedAt: checkedAt })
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
                    connectionRowVersion: connection.rowVersion,
                    secret: {
                        id: secret.id,
                        name: secret.name,
                        version: secret.version,
                        ciphertext: secret.ciphertext,
                        wrappedDek: secret.wrappedDek,
                        kekId: secret.kekId,
                        fingerprint: secret.fingerprint
                    }
                })
                .from(connection)
                .leftJoin(
                    secret,
                    and(
                        eq(secret.orgId, connection.orgId),
                        eq(secret.scope, connectionScope(connectionId)),
                        eq(secret.name, name)
                    )
                )
                .where(and(eq(connection.orgId, scope.orgId), eq(connection.id, connectionId)))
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
