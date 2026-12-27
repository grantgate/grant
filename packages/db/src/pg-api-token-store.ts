// SPDX-License-Identifier: Apache-2.0
// ApiTokenRepository on Postgres (.plan/10 §6.5, 12 §7). Ids are uuid columns: anything else is not found,
// as on SQLite and D1.

import type {
    ApiTokenQuery,
    ApiTokenRecord,
    ApiTokenRepository,
    NewApiToken,
    OrgScope
} from '@grantgate/core'
import { and, desc, eq, gte, isNull, lt, lte, or } from 'drizzle-orm'
import { isUuid } from './config-store.ts'
import type { PgDb } from './pg-store.ts'
import { apiToken } from './schema/pg.ts'

type Row = typeof apiToken.$inferSelect

const toRecord = ({ tokenHash: _hash, ...row }: Row): ApiTokenRecord => ({
    ...row,
    kind: row.kind as ApiTokenRecord['kind'],
    scopes: row.scopes as ApiTokenRecord['scopes'],
    source: row.source as ApiTokenRecord['source']
})

export function createPgApiTokenStore(db: PgDb): ApiTokenRepository {
    return {
        async createApiToken({
            hash,
            lastUsedAt: _used,
            lastUsedIp: _ip,
            revokedAt: _revoked,
            ...token
        }: NewApiToken & Partial<ApiTokenRecord>) {
            await db.insert(apiToken).values({ ...token, tokenHash: hash })
        },

        async findApiTokenByHash(hash) {
            const [row] = await db.select().from(apiToken).where(eq(apiToken.tokenHash, hash)).limit(1)

            return row && toRecord(row)
        },

        async listApiTokens(scope: OrgScope, { projectId, since, limit, after }: ApiTokenQuery) {
            if (
                !isUuid(scope.orgId) ||
                (projectId !== undefined && !isUuid(projectId)) ||
                (after !== undefined && !isUuid(after.id))
            ) {
                return []
            }

            const rows = await db
                .select()
                .from(apiToken)
                .where(
                    and(
                        eq(apiToken.orgId, scope.orgId),
                        projectId === undefined ? undefined : eq(apiToken.projectId, projectId),
                        // Still live at `since`: not revoked or expired before it.
                        or(isNull(apiToken.revokedAt), gte(apiToken.revokedAt, since)),
                        gte(apiToken.expiresAt, since),
                        ...(after === undefined
                            ? []
                            : [
                                  // Where the index starts reading: without it, every token newer than the
                                  // cursor is read and tested.
                                  lte(apiToken.createdAt, after.createdAt),
                                  or(lt(apiToken.createdAt, after.createdAt), lt(apiToken.id, after.id))
                              ])
                    )
                )
                .orderBy(desc(apiToken.createdAt), desc(apiToken.id))
                .limit(limit)

            return rows.map(toRecord)
        },

        async revokeApiToken(scope, id, now) {
            if (!isUuid(scope.orgId) || !isUuid(id)) {
                return false
            }

            const revoked = await db
                .update(apiToken)
                .set({ revokedAt: now })
                .where(and(eq(apiToken.orgId, scope.orgId), eq(apiToken.id, id), isNull(apiToken.revokedAt)))
                .returning({ id: apiToken.id })

            return revoked.length === 1
        },

        async touchApiToken(id, { at, ip, since }) {
            await db
                .update(apiToken)
                .set({ lastUsedAt: at, lastUsedIp: ip })
                .where(
                    and(eq(apiToken.id, id), or(isNull(apiToken.lastUsedAt), lte(apiToken.lastUsedAt, since)))
                )
        }
    }
}
