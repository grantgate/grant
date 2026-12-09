// SPDX-License-Identifier: Apache-2.0
// SetupRepository on SQLite, shared by better-sqlite3 and D1 (.plan/10 §11.5, 12 D-12.24). Finishing setup
// is one atomic group: `setup_completed` is written first, only while a matching unexpired token exists and
// the URL name is free, and every other statement runs only if that row carries this call's organization id.
// Nothing here may import Node APIs: the D1 entry bundles this file for Workers.

import type { CompleteSetupResult, CompleteSetupWrite, SetupRepository, SetupState } from '@grantgate/core'
import { sql } from 'drizzle-orm'
import { iso, type SqliteDriver } from './sqlite-store.ts'

interface StoredToken {
    hash: string
    createdAt: string
    expiresAt: string
}

export function createSqliteSetupStore(driver: SqliteDriver): SetupRepository {
    const { db } = driver

    const read = async () => {
        const rows = await db.all<{ key: string; value: string }>(sql`
            SELECT key, value FROM instance_setting WHERE key IN ('setup_token', 'setup_completed')`)

        return new Map(rows.map((row) => [row.key, JSON.parse(row.value) as unknown]))
    }

    return {
        async getSetupState(): Promise<SetupState> {
            const settings = await read()

            if (settings.has('setup_completed')) {
                return { completed: true }
            }

            const token = settings.get('setup_token') as StoredToken | undefined

            return {
                completed: false,
                token: token
                    ? {
                          hash: token.hash,
                          createdAt: new Date(token.createdAt),
                          expiresAt: new Date(token.expiresAt)
                      }
                    : null
            }
        },

        async saveSetupToken(token) {
            const value: StoredToken = {
                hash: token.hash,
                createdAt: iso(token.createdAt),
                expiresAt: iso(token.expiresAt)
            }
            const [saved] = await driver.atomic([
                (db) =>
                    db.run(sql`
                        INSERT INTO instance_setting (key, value, updated_at)
                        SELECT 'setup_token', ${JSON.stringify(value)}, ${iso(token.createdAt)}
                        WHERE NOT EXISTS (SELECT 1 FROM instance_setting WHERE key = 'setup_completed')
                        ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
            ])

            return saved === 1
        },

        async completeSetup(write: CompleteSetupWrite): Promise<CompleteSetupResult> {
            const at = iso(write.now)
            const { organization } = write
            const completed = {
                at,
                ownerId: write.userId,
                organizationId: organization.id
            }
            // Only inside the group that wrote `setup_completed` for this organization.
            const mine = sql`EXISTS (SELECT 1 FROM instance_setting
                WHERE key = 'setup_completed' AND json_extract(value, '$.organizationId') = ${organization.id})`

            const [won] = await driver.atomic([
                (db) =>
                    db.run(sql`
                        INSERT INTO instance_setting (key, value, updated_at)
                        SELECT 'setup_completed', ${JSON.stringify(completed)}, ${at}
                        WHERE EXISTS (SELECT 1 FROM instance_setting
                                      WHERE key = 'setup_token'
                                        AND json_extract(value, '$.hash') = ${write.tokenHash}
                                        AND json_extract(value, '$.expiresAt') > ${at})
                          AND NOT EXISTS (SELECT 1 FROM auth_organization WHERE slug = ${organization.slug})
                        ON CONFLICT (key) DO NOTHING`),
                (db) =>
                    db.run(sql`
                        INSERT INTO auth_organization (id, name, slug, logo, metadata, created_at)
                        SELECT ${organization.id}, ${organization.name}, ${organization.slug}, NULL, NULL, ${at}
                        WHERE ${mine}`),
                (db) =>
                    db.run(sql`
                        INSERT INTO auth_member (id, organization_id, user_id, role, created_at)
                        SELECT ${write.memberId}, ${organization.id}, ${write.userId}, 'owner', ${at}
                        WHERE ${mine}`),
                (db) =>
                    db.run(sql`
                        UPDATE auth_user SET is_instance_admin = 1, updated_at = ${at}
                        WHERE id = ${write.userId} AND ${mine}`),
                (db) => db.run(sql`DELETE FROM instance_setting WHERE key = 'setup_token' AND ${mine}`)
            ])

            if (won === 1) {
                return 'completed'
            }

            const [taken] = await db.all(
                sql`SELECT 1 FROM auth_organization WHERE slug = ${organization.slug} LIMIT 1`
            )

            return taken ? 'slug_taken' : 'invalid_token'
        }
    }
}
