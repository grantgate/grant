// SPDX-License-Identifier: Apache-2.0
// CardMessageStore on Postgres (.plan/10 §10.1). Ids are uuid columns: anything else is not found, as on
// SQLite and D1.

import { type OrgScope, RELEASE_CARD_JOB, RUN_CARD_JOB, RUN_CARD_PRIORITY, runCardKey } from '@grantgate/core'
import { and, asc, eq, type SQL, sql } from 'drizzle-orm'
import type {
    CardLease,
    CardMessageRow,
    CardMessageStore,
    CardRecord,
    CardUpdateMode
} from './card-message-store.ts'
import { isUuid } from './config-store.ts'
import type { PgDb } from './pg-store.ts'
import { cardMessage } from './schema/pg.ts'

type Row = typeof cardMessage.$inferSelect

// A column a `CardMessageRow` does not hold is left out here, or it would reach callers with the rest.
const toRow = ({
    leaseBy: _by,
    leaseUntil: _until,
    leaseSend: _send,
    refusedHash: _refused,
    ...row
}: Row): CardMessageRow => ({
    ...row,
    updateMode: row.updateMode as CardUpdateMode,
    channelMode: row.channelMode as CardMessageRow['channelMode'],
    platformRef: row.platformRef as Record<string, string> | null
})

/** `sqliteRedraws` on Postgres. */
export const pgRedraws = (which: SQL, seed: string, now: Date) => {
    const approval = sql`card_message.card_key = ${runCardKey('')}::text || card_message.run_id::text`
    const channels = sql`jsonb_build_array(card_message.channel_id)`

    return sql`
        INSERT INTO job (id, org_id, type, payload, status, priority, run_at, max_attempts, dedupe_key, created_at, updated_at)
        SELECT (substr(${seed}::text, 1, 24)
                    || lpad(to_hex(row_number() OVER (ORDER BY card_message.id)), 12, '0'))::uuid,
               card_message.org_id,
               CASE WHEN card_message.run_id IS NULL THEN ${RELEASE_CARD_JOB}::text ELSE ${RUN_CARD_JOB}::text END,
               CASE WHEN card_message.run_id IS NULL
                        THEN jsonb_build_object('releaseId', card_message.release_id, 'channels', ${channels}, 'redraw', true)
                    WHEN ${approval} THEN jsonb_build_object('runId', card_message.run_id, 'channels', ${channels})
                    ELSE jsonb_build_object('runId', card_message.run_id, 'channels', ${channels}, 'redraw', true)
               END,
               'pending', CASE WHEN card_message.run_id IS NULL THEN 0 ELSE ${RUN_CARD_PRIORITY}::integer END,
               ${now}::timestamptz, 5, NULL, ${now}::timestamptz, ${now}::timestamptz
        FROM card_message
        WHERE ${which}
          AND card_message.update_mode = 'in_place' AND card_message.platform_ref IS NOT NULL
          AND coalesce(card_message.run_id, card_message.release_id) IS NOT NULL
          AND (card_message.run_id IS NULL OR NOT (${approval})
               OR EXISTS (SELECT 1 FROM run WHERE run.id = card_message.run_id AND run.status = 'awaiting_approval'))`
}

export function createPgCardMessageStore(db: PgDb): CardMessageStore {
    return {
        async leaseCardMessage(scope: OrgScope, lease: CardLease) {
            if (![scope.orgId, lease.id, lease.projectId, lease.connectionId].every(isUuid)) {
                return undefined
            }

            await db
                .insert(cardMessage)
                .values({
                    id: lease.id,
                    orgId: scope.orgId,
                    projectId: lease.projectId,
                    channelId: lease.channelId,
                    connectionId: lease.connectionId,
                    cardKey: lease.cardKey,
                    updateMode: lease.updateMode,
                    releaseId: lease.releaseId,
                    createdAt: lease.now,
                    updatedAt: lease.now
                })
                .onConflictDoNothing({
                    target: [cardMessage.projectId, cardMessage.channelId, cardMessage.cardKey]
                })

            const [row] = await db
                .update(cardMessage)
                .set({
                    leaseBy: lease.holder,
                    leaseUntil: lease.until,
                    // Taking a card sends nothing, so it writes no mark (`markCardSend`). From the row as it was: a
                    // mark left by a lease another holder let lapse unrecorded goes to `lapsedSend`, in this
                    // same write, and stays there until a record clears it.
                    lapsedSend: sql`CASE WHEN ${cardMessage.leaseBy} <> ${lease.holder} AND ${cardMessage.leaseSend} IS NOT NULL THEN ${cardMessage.leaseSend} ELSE ${cardMessage.lapsedSend} END`
                })
                .where(
                    and(
                        eq(cardMessage.orgId, scope.orgId),
                        eq(cardMessage.projectId, lease.projectId),
                        eq(cardMessage.channelId, lease.channelId),
                        eq(cardMessage.cardKey, lease.cardKey),
                        sql`(${cardMessage.leaseBy} IS NULL OR ${cardMessage.leaseBy} = ${lease.holder} OR ${cardMessage.leaseUntil} <= ${lease.now}::timestamptz)`
                    )
                )
                .returning()

            return row && toRow(row)
        },

        async markCardSend(scope: OrgScope, id: string, holder: string, send: string | null, until: Date) {
            if (!isUuid(scope.orgId) || !isUuid(id)) {
                return false
            }

            const updated = await db
                .update(cardMessage)
                .set({ leaseUntil: until, renderHash: null, ...(send !== null && { leaseSend: send }) })
                .where(
                    and(
                        eq(cardMessage.orgId, scope.orgId),
                        eq(cardMessage.id, id),
                        eq(cardMessage.leaseBy, holder)
                    )
                )
                .returning({ id: cardMessage.id })

            return updated.length === 1
        },

        async recordCardMessage(scope: OrgScope, record: CardRecord) {
            if (!isUuid(scope.orgId) || !isUuid(record.id)) {
                return false
            }

            const updated = await db
                .update(cardMessage)
                .set({
                    connectionId: record.connectionId,
                    updateMode: record.updateMode,
                    target: record.target,
                    channelMode: record.channelMode,
                    platformRef: record.platformRef,
                    threadKey: record.threadKey,
                    lastEvent: record.lastEvent,
                    releaseVersion: record.releaseVersion,
                    releaseRevision: record.releaseRevision,
                    configRevisionId: record.configRevisionId,
                    runId: record.runId ?? null,
                    renderHash: record.renderHash ?? null,
                    seq: sql`${cardMessage.seq} + 1`,
                    leaseBy: null,
                    leaseUntil: null,
                    leaseSend: null,
                    lapsedSend: null,
                    updatedAt: record.now
                })
                .where(
                    and(
                        eq(cardMessage.orgId, scope.orgId),
                        eq(cardMessage.id, record.id),
                        eq(cardMessage.leaseBy, record.holder)
                    )
                )
                .returning({ id: cardMessage.id })

            return updated.length === 1
        },

        async releaseCardMessage(scope: OrgScope, id: string, holder: string) {
            if (!isUuid(scope.orgId) || !isUuid(id)) {
                return
            }

            await db
                .update(cardMessage)
                .set({ leaseBy: null, leaseUntil: null, leaseSend: null })
                .where(
                    and(
                        eq(cardMessage.orgId, scope.orgId),
                        eq(cardMessage.id, id),
                        eq(cardMessage.leaseBy, holder)
                    )
                )
        },

        async redrawIfRestored(scope: OrgScope, cardId: string, now: Date, jobSeed: string) {
            if (!isUuid(scope.orgId) || !isUuid(cardId)) return

            const card = sql`card_message.id = ${cardId}::uuid AND card_message.org_id = ${scope.orgId}::uuid`

            await db.transaction(
                async (tx) => {
                    // Locked, and judged only then: a restore that is committing holds this row and is waited
                    // for, and read committed reads the row as it left it. With `archived_at IS NULL` in the
                    // WHERE, a project this statement still sees as archived would be passed over unwaited.
                    // Nothing here or in a restore locks a card, so the two cannot deadlock.
                    const held = await tx.execute<{ archived: boolean }>(sql`
                        SELECT archived_at IS NOT NULL AS archived FROM project
                        WHERE id = (SELECT project_id FROM card_message WHERE ${card}) FOR SHARE`)
                    if (held.rows[0]?.archived === false) await tx.execute(pgRedraws(card, jobSeed, now))
                },
                { isolationLevel: 'read committed' }
            )
        },

        async listCardMessages(scope: OrgScope, projectId: string, cardKey: string) {
            if (!isUuid(scope.orgId) || !isUuid(projectId)) {
                return []
            }

            const rows = await db
                .select()
                .from(cardMessage)
                .where(
                    and(
                        eq(cardMessage.orgId, scope.orgId),
                        eq(cardMessage.projectId, projectId),
                        eq(cardMessage.cardKey, cardKey)
                    )
                )
                .orderBy(asc(cardMessage.channelId))

            return rows.map(toRow)
        }
    }
}
