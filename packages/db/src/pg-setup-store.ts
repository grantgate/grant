// SPDX-License-Identifier: Apache-2.0
// SetupRepository on Postgres (.plan/10 §11.5, 12 D-12.24). Finishing setup is one transaction that first
// deletes the matching unexpired token: only the call whose delete returns the row writes anything else.

import type { CompleteSetupResult, CompleteSetupWrite, SetupRepository, SetupState } from '@grantgate/core'
import { sql } from 'drizzle-orm'
import type { PgDb } from './pg-store.ts'

interface StoredToken {
    hash: string
    createdAt: string
    expiresAt: string
}

/** Rolled back on purpose: the URL name was taken after the token was claimed. */
class SlugTaken extends Error {}

export function createPgSetupStore(db: PgDb): SetupRepository {
    return {
        async getSetupState(): Promise<SetupState> {
            const { rows } = await db.execute<{ key: string; value: unknown }>(sql`
                SELECT key, value FROM instance_setting WHERE key IN ('setup_token', 'setup_completed')`)
            const settings = new Map(rows.map((row) => [row.key, row.value]))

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
                createdAt: token.createdAt.toISOString(),
                expiresAt: token.expiresAt.toISOString()
            }

            return db.transaction(async (tx) => {
                // Serializes with completeSetup: a token is never saved after setup completed.
                await tx.execute(
                    sql`SELECT pg_advisory_xact_lock(hashtextextended('instance_setting:setup', 0))`
                )

                const { rows } = await tx.execute<{ key: string }>(sql`
                    INSERT INTO instance_setting (key, value, updated_at)
                    SELECT 'setup_token', ${JSON.stringify(value)}::jsonb, ${token.createdAt}::timestamptz
                    WHERE NOT EXISTS (SELECT 1 FROM instance_setting WHERE key = 'setup_completed')
                    ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
                    RETURNING key`)

                return rows.length === 1
            })
        },

        async completeSetup(write: CompleteSetupWrite): Promise<CompleteSetupResult> {
            const { organization } = write
            const completed = {
                at: write.now.toISOString(),
                ownerId: write.userId,
                organizationId: organization.id
            }

            try {
                return await db.transaction(async (tx) => {
                    await tx.execute(
                        sql`SELECT pg_advisory_xact_lock(hashtextextended('instance_setting:setup', 0))`
                    )

                    const claimed = await tx.execute<{ key: string }>(sql`
                        DELETE FROM instance_setting
                        WHERE key = 'setup_token' AND value ->> 'hash' = ${write.tokenHash}
                          AND (value ->> 'expiresAt')::timestamptz > ${write.now}::timestamptz
                          AND NOT EXISTS (SELECT 1 FROM instance_setting WHERE key = 'setup_completed')
                        RETURNING key`)

                    if (claimed.rows.length === 0) {
                        return 'invalid_token' as const
                    }

                    const free = await tx.execute<{ id: string }>(sql`
                        INSERT INTO auth_organization (id, name, slug, logo, metadata, created_at)
                        VALUES (${organization.id}::uuid, ${organization.name}, ${organization.slug}, NULL, NULL,
                                ${write.now}::timestamptz)
                        ON CONFLICT (slug) DO NOTHING
                        RETURNING id`)

                    if (free.rows.length === 0) {
                        throw new SlugTaken()
                    }

                    await tx.execute(sql`
                        INSERT INTO auth_member (id, organization_id, user_id, role, created_at)
                        VALUES (${write.memberId}::uuid, ${organization.id}::uuid, ${write.userId}::uuid, 'owner',
                                ${write.now}::timestamptz)`)
                    await tx.execute(sql`
                        UPDATE auth_user SET is_instance_admin = true, updated_at = ${write.now}::timestamptz
                        WHERE id = ${write.userId}::uuid`)
                    await tx.execute(sql`
                        INSERT INTO instance_setting (key, value, updated_at)
                        VALUES ('setup_completed', ${JSON.stringify(completed)}::jsonb, ${write.now}::timestamptz)`)

                    return 'completed' as const
                })
            } catch (error) {
                if (error instanceof SlugTaken) {
                    return 'slug_taken'
                }

                throw error
            }
        }
    }
}
