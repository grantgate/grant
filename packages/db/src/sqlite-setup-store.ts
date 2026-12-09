// SPDX-License-Identifier: Apache-2.0
// SetupRepository on SQLite, shared by better-sqlite3 and D1 (.plan/10 §11.5, 12 D-12.24). Each token is an
// `instance_setting` row `setup_token:<hash>`. Finishing setup is one atomic group: `setup_completed` is
// written first, only while a matching unexpired token exists and the URL name is free, and every other
// statement runs only if that row carries this call's organization id.
// Nothing here may import Node APIs: the D1 entry bundles this file for Workers.

import {
    type CompleteSetupResult,
    type CompleteSetupWrite,
    MAX_SETUP_TOKENS,
    type SetupRepository,
    type SetupState
} from '@grantgate/core'
import { sql } from 'drizzle-orm'
import { iso, type SqliteDriver } from './sqlite-store.ts'

interface StoredToken {
    hash: string
    createdAt: string
    expiresAt: string
}

const PREFIX = 'setup_token:'
const isToken = sql.raw(`substr(key, 1, ${PREFIX.length}) = '${PREFIX}'`)
const completedExists = sql`EXISTS (SELECT 1 FROM instance_setting WHERE key = 'setup_completed')`

export function createSqliteSetupStore(driver: SqliteDriver): SetupRepository {
    const { db } = driver

    /** A token with this hash that has not expired at `at`, while setup has not completed. */
    const validToken = (hash: string, at: string) => sql`(EXISTS (SELECT 1 FROM instance_setting
        WHERE key = ${PREFIX + hash} AND json_extract(value, '$.expiresAt') > ${at}) AND NOT ${completedExists})`

    return {
        async getSetupState(): Promise<SetupState> {
            const rows = await db.all<{ key: string; value: string }>(sql`
                SELECT key, value FROM instance_setting WHERE key = 'setup_completed' OR ${isToken}`)

            if (rows.some((row) => row.key === 'setup_completed')) {
                return { completed: true }
            }

            const tokens = rows
                .map((row) => JSON.parse(row.value) as StoredToken)
                .map((token) => ({
                    hash: token.hash,
                    createdAt: new Date(token.createdAt),
                    expiresAt: new Date(token.expiresAt)
                }))
                .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())

            return { completed: false, tokens }
        },

        async saveSetupToken(token) {
            const at = iso(token.createdAt)
            const value: StoredToken = { hash: token.hash, createdAt: at, expiresAt: iso(token.expiresAt) }
            const [saved] = await driver.atomic([
                // Replicas started with the same GRANT_SETUP_TOKEN store one row.
                (db) =>
                    db.run(sql`
                        INSERT INTO instance_setting (key, value, updated_at)
                        SELECT ${PREFIX + token.hash}, ${JSON.stringify(value)}, ${at}
                        WHERE NOT ${completedExists}
                        ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`),
                (db) =>
                    db.run(sql`
                        DELETE FROM instance_setting
                        WHERE ${isToken} AND json_extract(value, '$.expiresAt') <= ${at}`),
                (db) =>
                    db.run(sql`
                        DELETE FROM instance_setting
                        WHERE ${isToken} AND key NOT IN (
                            SELECT key FROM instance_setting WHERE ${isToken}
                            ORDER BY json_extract(value, '$.createdAt') DESC, key LIMIT ${MAX_SETUP_TOKENS})`)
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
                        WHERE ${validToken(write.tokenHash, at)}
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
                (db) => db.run(sql`DELETE FROM instance_setting WHERE ${isToken} AND ${mine}`)
            ])

            if (won === 1) {
                return 'completed'
            }

            // The token decides first: a used or expired one is never blamed on the URL name.
            const [valid] = await db.all(sql`SELECT 1 WHERE ${validToken(write.tokenHash, at)}`)

            if (!valid) {
                return 'invalid_token'
            }

            const [taken] = await db.all(
                sql`SELECT 1 FROM auth_organization WHERE slug = ${organization.slug} LIMIT 1`
            )

            return taken ? 'slug_taken' : 'invalid_token'
        }
    }
}
