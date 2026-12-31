// SPDX-License-Identifier: Apache-2.0
// ProjectSecretStore on SQLite, shared by better-sqlite3 and D1. A write is one statement that carries every
// condition: who may own the value, the connection's version, the value's version and the limit. What refused
// it is read afterwards, only to say so.
// Nothing here may import Node APIs: the D1 entry bundles this file for Workers.

import type { OrgScope } from '@grantgate/core'
import { and, asc, eq, exists, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { isUuid, sameId } from './config-store.ts'
import {
    MAX_PROJECT_SECRETS,
    type ProjectSecretPlace,
    type ProjectSecretStore,
    type ProjectSecretWrite,
    projectSecretScope,
    UNSENT_RUN_STATUSES
} from './project-secret-store.ts'
import { configRevision, connection, project, run, secret } from './schema/sqlite.ts'
import { iso, type SqliteDriver } from './sqlite-store.ts'

export function createSqliteProjectSecretStore(driver: SqliteDriver): ProjectSecretStore {
    const { db } = driver

    const projectOf = (orgId: string, projectId: string, state?: ReturnType<typeof isNull>) =>
        exists(
            db
                .select({ one: sql`1` })
                .from(project)
                .where(and(eq(project.id, projectId), eq(project.orgId, orgId), state))
        )

    /** Whether the project is there and archived: asked only of a write that changed nothing. */
    async function archived(orgId: string, projectId: string) {
        const [row] = await db
            .select({ id: project.id })
            .from(project)
            .where(and(eq(project.id, projectId), eq(project.orgId, orgId), isNotNull(project.archivedAt)))

        return row !== undefined
    }

    /** The connection, when both it and the project are of the organization. */
    const connectionOf = (orgId: string, { projectId, connectionId }: ProjectSecretPlace) =>
        and(
            eq(connection.orgId, orgId),
            eq(connection.id, sameId(connectionId)),
            projectOf(orgId, sameId(projectId))
        )

    async function whyNotWritten(orgId: string, write: ProjectSecretWrite) {
        const [held] = await db
            .select({ rowVersion: connection.rowVersion })
            .from(connection)
            .where(connectionOf(orgId, write))

        if (!held) {
            return 'not_found' as const
        }

        if (await archived(orgId, sameId(write.projectId))) {
            return 'archived' as const
        }

        if (held.rowVersion !== write.connectionRowVersion || write.secret.version !== 1) {
            return 'stale' as const
        }

        const kept = await db
            .select({ name: secret.name })
            .from(secret)
            .where(
                and(
                    eq(secret.orgId, orgId),
                    eq(secret.scope, projectSecretScope(write.projectId, write.connectionId))
                )
            )

        return kept.length >= MAX_PROJECT_SECRETS && !kept.some((row) => row.name === write.secret.name)
            ? ('full' as const)
            : ('stale' as const)
    }

    return {
        async listProjectSecrets(scope: OrgScope, projectId: string) {
            const orgId = sameId(scope.orgId)
            // Through the connections of the organization: a value left under any other is not listed.
            const rows = await db
                .select({
                    connectionId: connection.id,
                    id: secret.id,
                    name: secret.name,
                    version: secret.version,
                    fingerprint: secret.fingerprint,
                    updatedAt: secret.updatedAt,
                    updatedBy: secret.updatedBy
                })
                .from(connection)
                .innerJoin(
                    secret,
                    and(
                        eq(secret.orgId, connection.orgId),
                        eq(secret.scope, sql`${projectSecretScope(projectId, '')} || ${connection.id}`)
                    )
                )
                .where(and(eq(connection.orgId, orgId), projectOf(orgId, sameId(projectId))))
                .orderBy(asc(connection.name), asc(secret.name))

            return rows.map((row) => ({ ...row, updatedAt: new Date(row.updatedAt) }))
        },

        async writeProjectSecret(scope: OrgScope, write: ProjectSecretWrite) {
            if (!isUuid(scope.orgId) || !isUuid(write.projectId) || !isUuid(write.connectionId)) {
                return 'not_found' as const
            }

            const orgId = sameId(scope.orgId)
            const item = write.secret
            const under = projectSecretScope(write.projectId, write.connectionId)
            const at = iso(write.now)
            const allowed = sql`
                EXISTS (SELECT 1 FROM project WHERE id = ${sameId(write.projectId)} AND org_id = ${orgId}
                        AND archived_at IS NULL)
                AND EXISTS (SELECT 1 FROM connection WHERE id = ${sameId(write.connectionId)}
                            AND org_id = ${orgId} AND row_version = ${write.connectionRowVersion})`
            const [written] = await driver.atomic([
                (db) =>
                    db.run(
                        item.version === 1
                            ? sql`
                                INSERT INTO secret (id, org_id, scope, name, ciphertext, wrapped_dek, kek_id, version,
                                                    fingerprint, created_by, created_at, updated_by, updated_at)
                                SELECT ${item.id}, ${orgId}, ${under}, ${item.name}, ${item.ciphertext},
                                       ${item.wrappedDek}, ${item.kekId}, 1, ${item.fingerprint}, ${write.by}, ${at},
                                       ${write.by}, ${at}
                                WHERE ${allowed}
                                      AND (SELECT COUNT(*) FROM secret WHERE org_id = ${orgId} AND scope = ${under})
                                          < ${MAX_PROJECT_SECRETS}
                                ON CONFLICT DO NOTHING`
                            : sql`
                                UPDATE secret
                                SET ciphertext = ${item.ciphertext}, wrapped_dek = ${item.wrappedDek},
                                    kek_id = ${item.kekId}, version = ${item.version}, fingerprint = ${item.fingerprint},
                                    updated_by = ${write.by}, updated_at = ${at}
                                WHERE id = ${item.id} AND org_id = ${orgId} AND scope = ${under} AND name = ${item.name}
                                      AND version = ${item.version - 1} AND ${allowed}`
                    )
            ])

            return written === 1 ? ('written' as const) : whyNotWritten(orgId, write)
        },

        async deleteProjectSecret(scope: OrgScope, remove) {
            const orgId = sameId(scope.orgId)
            const [held] = await db
                .select({ id: connection.id })
                .from(connection)
                .where(connectionOf(orgId, remove))

            if (!held) {
                return 'not_found' as const
            }

            const row = and(
                eq(secret.orgId, orgId),
                eq(secret.scope, projectSecretScope(remove.projectId, remove.connectionId)),
                eq(secret.name, remove.name),
                eq(secret.id, sameId(remove.id))
            )
            const open = projectOf(orgId, sameId(remove.projectId), isNull(project.archivedAt))
            const [deleted] = await driver.atomic([
                (db) => db.delete(secret).where(and(row, eq(secret.version, remove.version), open))
            ])

            if (deleted === 1) {
                return 'deleted' as const
            }

            if (await archived(orgId, sameId(remove.projectId))) {
                return 'archived' as const
            }

            const [left] = await db.select({ id: secret.id }).from(secret).where(row)

            return left ? ('stale' as const) : ('not_found' as const)
        },

        async unsentRunDocuments(scope: OrgScope, projectId: string) {
            if (!isUuid(scope.orgId) || !isUuid(projectId)) {
                return []
            }

            const started = db
                .select({ id: run.configRevisionId })
                .from(run)
                .where(
                    and(
                        eq(run.orgId, sameId(scope.orgId)),
                        eq(run.projectId, sameId(projectId)),
                        inArray(run.status, [...UNSENT_RUN_STATUSES])
                    )
                )
            const rows = await db
                .select({ document: configRevision.document })
                .from(configRevision)
                .where(inArray(configRevision.id, started))

            return rows.map((row) => JSON.parse(row.document) as unknown)
        },

        async readProjectSecret(scope: OrgScope, place) {
            const orgId = sameId(scope.orgId)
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
                        eq(secret.scope, projectSecretScope(place.projectId, place.connectionId)),
                        eq(secret.name, place.name)
                    )
                )
                .where(connectionOf(orgId, place))

            return row
        }
    }
}
