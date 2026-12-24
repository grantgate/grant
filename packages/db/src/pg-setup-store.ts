// SPDX-License-Identifier: Apache-2.0
// SetupRepository on Postgres (.plan/10 §11.5, 12 D-12.24). Each token is an `instance_setting` row
// `setup_token:<hash>`. Saving a token and finishing setup take one advisory lock, so they never interleave;
// finishing checks the token first, then writes everything in the same transaction.

import {
    type CompleteSetupResult,
    type CompleteSetupWrite,
    MAX_SETUP_TOKENS,
    type SetupRepository,
    type SetupState
} from '@grantgate/core'
import { sql } from 'drizzle-orm'
import type { PgDb, Tx } from './pg-store.ts'

interface StoredToken {
    hash: string
    createdAt: string
    expiresAt: string
}

const PREFIX = 'setup_token:'
const isToken = sql.raw(`starts_with(key, '${PREFIX}')`)

/** What follows the setup lock must see a setup that completed during the wait, whatever the default. */
const readCommitted = { isolationLevel: 'read committed' } as const

/** Rolled back on purpose: the URL name was taken, so the token stays for another try. */
class SlugTaken extends Error {}

const lock = (tx: Tx) =>
    tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('instance_setting:setup', 0))`)

export function createPgSetupStore(db: PgDb): SetupRepository {
    return {
        async getSetupState(): Promise<SetupState> {
            const { rows } = await db.execute<{ key: string; value: StoredToken }>(sql`
                SELECT key, value FROM instance_setting WHERE key = 'setup_completed' OR ${isToken}`)

            if (rows.some((row) => row.key === 'setup_completed')) {
                return { completed: true }
            }

            const tokens = rows
                .map(({ value }) => ({
                    hash: value.hash,
                    createdAt: new Date(value.createdAt),
                    expiresAt: new Date(value.expiresAt)
                }))
                .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())

            return { completed: false, tokens }
        },

        async saveSetupToken(token) {
            const value: StoredToken = {
                hash: token.hash,
                createdAt: token.createdAt.toISOString(),
                expiresAt: token.expiresAt.toISOString()
            }

            return db.transaction(async (tx) => {
                await lock(tx)

                const { rows } = await tx.execute<{ key: string }>(sql`
                    INSERT INTO instance_setting (key, value, updated_at)
                    SELECT ${PREFIX + token.hash}, ${JSON.stringify(value)}::jsonb, ${token.createdAt}::timestamptz
                    WHERE NOT EXISTS (SELECT 1 FROM instance_setting WHERE key = 'setup_completed')
                    ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
                    RETURNING key`)

                await tx.execute(sql`
                    DELETE FROM instance_setting
                    WHERE ${isToken} AND (value ->> 'expiresAt')::timestamptz <= ${token.createdAt}::timestamptz`)
                await tx.execute(sql`
                    DELETE FROM instance_setting
                    WHERE ${isToken} AND key NOT IN (
                        SELECT key FROM instance_setting WHERE ${isToken}
                        ORDER BY (value ->> 'createdAt')::timestamptz DESC, key LIMIT ${MAX_SETUP_TOKENS})`)

                return rows.length === 1
            }, readCommitted)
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
                    await lock(tx)

                    const valid = await tx.execute<{ key: string }>(sql`
                        SELECT key FROM instance_setting
                        WHERE key = ${PREFIX + write.tokenHash}
                          AND (value ->> 'expiresAt')::timestamptz > ${write.now}::timestamptz
                          AND NOT EXISTS (SELECT 1 FROM instance_setting WHERE key = 'setup_completed')`)

                    if (valid.rows.length === 0) {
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
                    await tx.execute(sql`DELETE FROM instance_setting WHERE ${isToken}`)

                    return 'completed' as const
                }, readCommitted)
            } catch (error) {
                if (error instanceof SlugTaken) {
                    return 'slug_taken'
                }

                throw error
            }
        }
    }
}
