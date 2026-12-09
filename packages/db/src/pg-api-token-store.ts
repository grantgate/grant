// SPDX-License-Identifier: Apache-2.0
// ApiTokenRepository on Postgres (.plan/10 §6.5, 12 §7). Ids are uuid columns: anything else is not found,
// as on SQLite and D1.

import type { ApiTokenRecord, ApiTokenRepository, NewApiToken, OrgScope } from '@grantgate/core'
import { and, desc, eq, isNull, lt, or } from 'drizzle-orm'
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

        async listApiTokens(scope: OrgScope, filter = {}) {
            if (!isUuid(scope.orgId) || (filter.projectId !== undefined && !isUuid(filter.projectId))) {
                return []
            }

            const rows = await db
                .select()
                .from(apiToken)
                .where(
                    and(
                        eq(apiToken.orgId, scope.orgId),
                        filter.projectId === undefined ? undefined : eq(apiToken.projectId, filter.projectId)
                    )
                )
                .orderBy(desc(apiToken.createdAt), desc(apiToken.id))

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
                    and(eq(apiToken.id, id), or(isNull(apiToken.lastUsedAt), lt(apiToken.lastUsedAt, since)))
                )
        }
    }
}
