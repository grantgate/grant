// SPDX-License-Identifier: Apache-2.0
// ApiTokenRepository on SQLite, shared by better-sqlite3 and D1 (.plan/10 §6.5, 12 §7).
// Nothing here may import Node APIs: the D1 entry bundles this file for Workers.

import type {
    ApiTokenQuery,
    ApiTokenRecord,
    ApiTokenRepository,
    NewApiToken,
    OrgScope
} from '@grantgate/core'
import { and, desc, eq, gte, isNull, lt, lte, or } from 'drizzle-orm'
import { sameId } from './config-store.ts'
import { apiToken } from './schema/sqlite.ts'
import { iso, type SqliteDriver } from './sqlite-store.ts'

type Row = typeof apiToken.$inferSelect

const date = (text: string | null) => (text === null ? null : new Date(text))

const toRecord = (row: Row): ApiTokenRecord => ({
    id: row.id,
    orgId: row.orgId,
    kind: row.kind as ApiTokenRecord['kind'],
    projectId: row.projectId,
    userId: row.userId,
    name: row.name,
    prefix: row.prefix,
    last4: row.last4,
    scopes: JSON.parse(row.scopes) as ApiTokenRecord['scopes'],
    source: row.source as ApiTokenRecord['source'],
    expiresAt: new Date(row.expiresAt),
    lastUsedAt: date(row.lastUsedAt),
    lastUsedIp: row.lastUsedIp,
    revokedAt: date(row.revokedAt),
    createdBy: row.createdBy,
    createdAt: new Date(row.createdAt)
})

export function createSqliteApiTokenStore(driver: SqliteDriver): ApiTokenRepository {
    const { db } = driver

    return {
        async createApiToken(token: NewApiToken) {
            await driver.atomic([
                (db) =>
                    db.insert(apiToken).values({
                        id: token.id,
                        orgId: token.orgId,
                        kind: token.kind,
                        projectId: token.projectId,
                        userId: token.userId,
                        name: token.name,
                        prefix: token.prefix,
                        last4: token.last4,
                        tokenHash: token.hash,
                        scopes: JSON.stringify(token.scopes),
                        source: token.source,
                        expiresAt: iso(token.expiresAt),
                        createdBy: token.createdBy,
                        createdAt: iso(token.createdAt)
                    })
            ])
        },

        async findApiTokenByHash(hash) {
            const [row] = await db.select().from(apiToken).where(eq(apiToken.tokenHash, hash)).limit(1)

            return row && toRecord(row)
        },

        async listApiTokens(scope: OrgScope, { projectId, since, limit, after }: ApiTokenQuery) {
            const at = iso(since)
            const rows = await db
                .select()
                .from(apiToken)
                .where(
                    and(
                        eq(apiToken.orgId, sameId(scope.orgId)),
                        projectId === undefined ? undefined : eq(apiToken.projectId, sameId(projectId)),
                        // Still live at `since`: not revoked or expired before it.
                        or(isNull(apiToken.revokedAt), gte(apiToken.revokedAt, at)),
                        gte(apiToken.expiresAt, at),
                        after === undefined
                            ? undefined
                            : or(
                                  lt(apiToken.createdAt, iso(after.createdAt)),
                                  and(
                                      eq(apiToken.createdAt, iso(after.createdAt)),
                                      lt(apiToken.id, sameId(after.id))
                                  )
                              )
                    )
                )
                .orderBy(desc(apiToken.createdAt), desc(apiToken.id))
                .limit(limit)

            return rows.map(toRecord)
        },

        async revokeApiToken(scope, id, now) {
            const [changed] = await driver.atomic([
                (db) =>
                    db
                        .update(apiToken)
                        .set({ revokedAt: iso(now) })
                        .where(
                            and(
                                eq(apiToken.orgId, sameId(scope.orgId)),
                                eq(apiToken.id, sameId(id)),
                                isNull(apiToken.revokedAt)
                            )
                        )
            ])
            if (changed !== 1) return undefined

            const [row] = await db
                .select()
                .from(apiToken)
                .where(and(eq(apiToken.orgId, sameId(scope.orgId)), eq(apiToken.id, sameId(id))))
                .limit(1)

            return row && toRecord(row)
        },

        async touchApiToken(id, { at, ip, since }) {
            await driver.atomic([
                (db) =>
                    db
                        .update(apiToken)
                        .set({ lastUsedAt: iso(at), lastUsedIp: ip })
                        .where(
                            and(
                                eq(apiToken.id, id),
                                or(isNull(apiToken.lastUsedAt), lte(apiToken.lastUsedAt, iso(since)))
                            )
                        )
            ])
        }
    }
}
