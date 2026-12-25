// SPDX-License-Identifier: Apache-2.0
// LegacyShimStore on Postgres. Ids are uuid columns: anything else is not found, as on SQLite and D1.

import type { OrgScope } from '@grantgate/core'
import { and, eq, sql } from 'drizzle-orm'
import { isUuid, sameId } from './config-store.ts'
import type { SealedSecretRow } from './connection-store.ts'
import { type LegacyShimStore, legacyShimKey, ORG_SECRET_SCOPE } from './legacy-shim-store.ts'
import type { PgDb } from './pg-store.ts'
import { instanceSetting, secret } from './schema/pg.ts'
import { authOrganization } from './schema/pg-auth.ts'

export function createPgLegacyShimStore(db: PgDb): LegacyShimStore {
    const named = (orgId: string, name: string) =>
        and(eq(secret.orgId, orgId), eq(secret.scope, ORG_SECRET_SCOPE), eq(secret.name, name))

    return {
        async findOrganizationBySlug(slug: string) {
            const [row] = await db
                .select({ id: authOrganization.id })
                .from(authOrganization)
                .where(eq(authOrganization.slug, slug))
                .limit(1)

            return row?.id
        },

        async getLegacyShimSetting(scope: OrgScope) {
            const [row] = await db
                .select({ value: instanceSetting.value })
                .from(instanceSetting)
                .where(eq(instanceSetting.key, legacyShimKey(sameId(scope.orgId))))
                .limit(1)

            return row?.value
        },

        async saveLegacyShimSetting(
            scope: OrgScope,
            setting: Record<string, unknown>,
            now: Date,
            over?: { read: unknown }
        ) {
            const key = legacyShimKey(sameId(scope.orgId))
            const written = { value: setting, updatedAt: now }
            const insert = db.insert(instanceSetting).values({ key, ...written })

            if (!over) {
                await insert.onConflictDoUpdate({ target: instanceSetting.key, set: written })
                return true
            }

            const rows =
                over.read === undefined
                    ? await insert.onConflictDoNothing().returning({ key: instanceSetting.key })
                    : await db
                          .update(instanceSetting)
                          .set(written)
                          .where(
                              and(
                                  eq(instanceSetting.key, key),
                                  // jsonb equality: the value, not how it is written.
                                  sql`${instanceSetting.value} = ${JSON.stringify(over.read)}::jsonb`
                              )
                          )
                          .returning({ key: instanceSetting.key })

            return rows.length === 1
        },

        async readOrgSecret(scope: OrgScope, name: string) {
            if (!isUuid(scope.orgId)) {
                return undefined
            }

            const [row] = await db
                .select({
                    id: secret.id,
                    name: secret.name,
                    version: secret.version,
                    ciphertext: secret.ciphertext,
                    wrappedDek: secret.wrappedDek,
                    kekId: secret.kekId,
                    fingerprint: secret.fingerprint,
                    updatedAt: secret.updatedAt
                })
                .from(secret)
                .where(named(sameId(scope.orgId), name))
                .limit(1)

            return row
        },

        async writeOrgSecret(scope: OrgScope, item: SealedSecretRow, by: string, now: Date) {
            if (!isUuid(scope.orgId)) {
                return false
            }

            const orgId = sameId(scope.orgId)
            const written =
                item.version === 1
                    ? await db
                          .insert(secret)
                          .values({
                              ...item,
                              orgId,
                              scope: ORG_SECRET_SCOPE,
                              createdBy: by,
                              createdAt: now,
                              updatedBy: by,
                              updatedAt: now
                          })
                          .onConflictDoNothing()
                          .returning({ id: secret.id })
                    : await db
                          .update(secret)
                          .set({
                              ciphertext: item.ciphertext,
                              wrappedDek: item.wrappedDek,
                              kekId: item.kekId,
                              version: item.version,
                              fingerprint: item.fingerprint,
                              updatedBy: by,
                              updatedAt: now
                          })
                          .where(
                              and(
                                  named(orgId, item.name),
                                  eq(secret.id, item.id),
                                  eq(secret.version, item.version - 1)
                              )
                          )
                          .returning({ id: secret.id })

            return written.length === 1
        }
    }
}
