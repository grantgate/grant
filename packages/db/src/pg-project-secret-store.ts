// SPDX-License-Identifier: Apache-2.0
// ProjectSecretStore on Postgres. A write holds its connection's row: one writer of a connection's values at
// a time, so the limit holds, and none while the connection is changed or deleted. What is read after the
// lock is read at read committed, as it is once the other write has committed.

import type { OrgScope } from '@grantgate/core'
import { and, asc, eq, exists, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { isUuid, sameId } from './config-store.ts'
import type { PgDb } from './pg-store.ts'
import {
    MAX_PROJECT_SECRETS,
    type ProjectSecretPlace,
    type ProjectSecretStore,
    type ProjectSecretWrite,
    projectSecretScope,
    UNSENT_RUN_STATUSES
} from './project-secret-store.ts'
import { configRevision, connection, project, run, secret } from './schema/pg.ts'

/** Ids are uuid columns: anything else is not found, as on SQLite and D1. */
const placed = (orgId: string, { projectId, connectionId }: ProjectSecretPlace) =>
    isUuid(orgId) && isUuid(projectId) && isUuid(connectionId)

export function createPgProjectSecretStore(db: PgDb): ProjectSecretStore {
    const projectOf = (orgId: string, projectId: string, state?: ReturnType<typeof isNull>) =>
        exists(
            db
                .select({ one: sql`1` })
                .from(project)
                .where(and(eq(project.id, projectId), eq(project.orgId, orgId), state))
        )

    /** The connection, when both it and the project are of the organization. */
    const connectionOf = (orgId: string, { projectId, connectionId }: ProjectSecretPlace) =>
        and(eq(connection.orgId, orgId), eq(connection.id, connectionId), projectOf(orgId, projectId))

    return {
        async listProjectSecrets(scope: OrgScope, projectId: string) {
            if (!isUuid(scope.orgId) || !isUuid(projectId)) {
                return []
            }

            // Through the connections of the organization: a value left under any other is not listed.
            return db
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
                        eq(
                            secret.scope,
                            sql`${projectSecretScope(projectId, '')}::text || ${connection.id}::text`
                        )
                    )
                )
                .where(and(eq(connection.orgId, scope.orgId), projectOf(scope.orgId, projectId)))
                .orderBy(asc(connection.name), asc(secret.name))
        },

        async writeProjectSecret(scope: OrgScope, write: ProjectSecretWrite) {
            if (!placed(scope.orgId, write)) {
                return 'not_found' as const
            }

            const orgId = sameId(scope.orgId)
            const item = write.secret
            const under = projectSecretScope(write.projectId, write.connectionId)

            return db.transaction(
                async (tx) => {
                    const [held] = await tx
                        .select({ rowVersion: connection.rowVersion })
                        .from(connection)
                        .where(connectionOf(orgId, write))
                        .for('no key update')

                    if (!held) {
                        return 'not_found' as const
                    }

                    // Held too, so that the project is not archived before this write is in.
                    const [owner] = await tx
                        .select({ archivedAt: project.archivedAt })
                        .from(project)
                        .where(and(eq(project.id, write.projectId), eq(project.orgId, orgId)))
                        .for('share')

                    if (owner?.archivedAt) {
                        return 'archived' as const
                    }

                    if (held.rowVersion !== write.connectionRowVersion) {
                        return 'stale' as const
                    }

                    const changed = {
                        ciphertext: item.ciphertext,
                        wrappedDek: item.wrappedDek,
                        kekId: item.kekId,
                        version: item.version,
                        fingerprint: item.fingerprint,
                        updatedBy: write.by,
                        updatedAt: write.now
                    }
                    const inScope = and(eq(secret.orgId, orgId), eq(secret.scope, under))

                    if (item.version !== 1) {
                        const rows = await tx
                            .update(secret)
                            .set(changed)
                            .where(
                                and(
                                    inScope,
                                    eq(secret.id, item.id),
                                    eq(secret.name, item.name),
                                    eq(secret.version, item.version - 1)
                                )
                            )
                            .returning({ id: secret.id })

                        return rows.length === 1 ? ('written' as const) : ('stale' as const)
                    }

                    const kept = await tx.select({ name: secret.name }).from(secret).where(inScope)

                    if (kept.some((row) => row.name === item.name)) {
                        return 'stale' as const
                    }

                    if (kept.length >= MAX_PROJECT_SECRETS) {
                        return 'full' as const
                    }

                    const rows = await tx
                        .insert(secret)
                        .values({
                            ...changed,
                            id: item.id,
                            orgId,
                            scope: under,
                            name: item.name,
                            createdBy: write.by,
                            createdAt: write.now
                        })
                        .onConflictDoNothing()
                        .returning({ id: secret.id })

                    return rows.length === 1 ? ('written' as const) : ('stale' as const)
                },
                { isolationLevel: 'read committed' }
            )
        },

        async deleteProjectSecret(scope: OrgScope, remove) {
            if (!placed(scope.orgId, remove) || !isUuid(remove.id)) {
                return 'not_found' as const
            }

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
                eq(secret.id, remove.id)
            )
            const open = projectOf(orgId, remove.projectId, isNull(project.archivedAt))
            const deleted = await db
                .delete(secret)
                .where(and(row, eq(secret.version, remove.version), open))
                .returning({ id: secret.id })

            if (deleted.length === 1) {
                return 'deleted' as const
            }

            const [kept] = await db
                .select({ id: project.id })
                .from(project)
                .where(
                    and(
                        eq(project.id, remove.projectId),
                        eq(project.orgId, orgId),
                        isNotNull(project.archivedAt)
                    )
                )

            if (kept) {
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

            return rows.map((row) => row.document)
        },

        async readProjectSecret(scope: OrgScope, place) {
            if (!placed(scope.orgId, place)) {
                return undefined
            }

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
                .where(connectionOf(scope.orgId, place))

            return row
        }
    }
}
