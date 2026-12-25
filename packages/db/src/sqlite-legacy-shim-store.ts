// SPDX-License-Identifier: Apache-2.0
// LegacyShimStore on SQLite, shared by better-sqlite3 and D1.
// Nothing here may import Node APIs: the D1 entry bundles this file for Workers.

import type { OrgScope } from '@grantgate/core'
import { and, eq } from 'drizzle-orm'
import { isUuid, sameId } from './config-store.ts'
import type { SealedSecretRow } from './connection-store.ts'
import { type LegacyShimStore, legacyShimKey, ORG_SECRET_SCOPE } from './legacy-shim-store.ts'
import { instanceSetting, secret } from './schema/sqlite.ts'
import { authOrganization } from './schema/sqlite-auth.ts'
import { iso, type SqliteDriver } from './sqlite-store.ts'

export function createSqliteLegacyShimStore({ db }: SqliteDriver): LegacyShimStore {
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

            return row && (JSON.parse(row.value) as unknown)
        },

        async saveLegacyShimSetting(
            scope: OrgScope,
            setting: Record<string, unknown>,
            now: Date,
            over?: { read: unknown }
        ) {
            const key = legacyShimKey(sameId(scope.orgId))
            const written = { value: JSON.stringify(setting), updatedAt: iso(now) }
            const insert = db.insert(instanceSetting).values({ key, ...written })

            if (!over) {
                await insert.onConflictDoUpdate({ target: instanceSetting.key, set: written })
                return true
            }

            if (over.read === undefined) {
                const added = await insert.onConflictDoNothing().returning({ key: instanceSetting.key })
                return added.length === 1
            }

            // Compared as read, so a row written by hand can be saved over; written only while its text is
            // still the one compared.
            const [row] = await db
                .select({ value: instanceSetting.value })
                .from(instanceSetting)
                .where(eq(instanceSetting.key, key))
                .limit(1)

            if (!row || JSON.stringify(JSON.parse(row.value)) !== JSON.stringify(over.read)) return false

            const rows = await db
                .update(instanceSetting)
                .set(written)
                .where(and(eq(instanceSetting.key, key), eq(instanceSetting.value, row.value)))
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

            return row && { ...row, updatedAt: new Date(row.updatedAt) }
        },

        async writeOrgSecret(scope: OrgScope, item: SealedSecretRow, by: string, now: Date) {
            if (!isUuid(scope.orgId)) {
                return false
            }

            const orgId = sameId(scope.orgId)
            const at = iso(now)
            const written =
                item.version === 1
                    ? await db
                          .insert(secret)
                          .values({
                              ...item,
                              orgId,
                              scope: ORG_SECRET_SCOPE,
                              createdBy: by,
                              createdAt: at,
                              updatedBy: by,
                              updatedAt: at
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
                              updatedAt: at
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
