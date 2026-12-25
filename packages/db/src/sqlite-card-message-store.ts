// SPDX-License-Identifier: Apache-2.0
// CardMessageStore on SQLite, shared by better-sqlite3 and D1 (.plan/10 §10.1). Nothing here may import Node
// APIs: the D1 entry bundles this file for Workers.

import { type OrgScope, RELEASE_CARD_JOB, RUN_CARD_JOB, RUN_CARD_PRIORITY, runCardKey } from '@grantgate/core'
import { and, asc, eq, type SQL, sql } from 'drizzle-orm'
import type {
    CardLease,
    CardMessageRow,
    CardMessageStore,
    CardRecord,
    CardUpdateMode
} from './card-message-store.ts'
import { sameId } from './config-store.ts'
import { cardMessage } from './schema/sqlite.ts'
import { iso, type SqliteDriver } from './sqlite-store.ts'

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
    platformRef: row.platformRef === null ? null : (JSON.parse(row.platformRef) as Record<string, string>),
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt)
})

/**
 * Queues a job for each card of `which` that its channel can edit, to draw it as things are now: the release's
 * job for the release's own news, the run's job for a card that shows a run (`redraw`: it edits what is there
 * and posts nothing), and the run's job for its approval card while the run still waits. Each job id is `seed`
 * with its last 12 hex digits replaced by the card's place among them.
 */
export const sqliteRedraws = (which: SQL, seed: string, now: Date) => {
    const at = now.toISOString()
    const approval = sql`card_message.card_key = ${runCardKey('')} || card_message.run_id`
    const channels = sql`json_array(card_message.channel_id)`

    return sql`
        INSERT INTO job (id, org_id, type, payload, status, priority, run_at, max_attempts, dedupe_key, created_at, updated_at)
        SELECT substr(${seed}, 1, 24) || printf('%012x', row_number() OVER (ORDER BY card_message.id)),
               card_message.org_id,
               CASE WHEN card_message.run_id IS NULL THEN ${RELEASE_CARD_JOB} ELSE ${RUN_CARD_JOB} END,
               CASE WHEN card_message.run_id IS NULL
                        THEN json_object('releaseId', card_message.release_id, 'channels', ${channels}, 'redraw', json('true'))
                    WHEN ${approval} THEN json_object('runId', card_message.run_id, 'channels', ${channels})
                    ELSE json_object('runId', card_message.run_id, 'channels', ${channels}, 'redraw', json('true'))
               END,
               'pending', CASE WHEN card_message.run_id IS NULL THEN 0 ELSE ${RUN_CARD_PRIORITY} END,
               ${at}, 5, NULL, ${at}, ${at}
        FROM card_message
        WHERE ${which}
          AND card_message.update_mode = 'in_place' AND card_message.platform_ref IS NOT NULL
          AND coalesce(card_message.run_id, card_message.release_id) IS NOT NULL
          AND (card_message.run_id IS NULL OR NOT (${approval})
               OR EXISTS (SELECT 1 FROM run WHERE run.id = card_message.run_id AND run.status = 'awaiting_approval'))`
}

export function createSqliteCardMessageStore(driver: SqliteDriver): CardMessageStore {
    const { db } = driver

    return {
        async leaseCardMessage(scope: OrgScope, lease: CardLease) {
            const orgId = sameId(scope.orgId)
            const at = iso(lease.now)

            await db.run(sql`
                INSERT INTO card_message (id, org_id, project_id, channel_id, connection_id, card_key, update_mode,
                                          release_id, created_at, updated_at)
                VALUES (${lease.id}, ${orgId}, ${lease.projectId}, ${lease.channelId}, ${lease.connectionId},
                        ${lease.cardKey}, ${lease.updateMode}, ${lease.releaseId}, ${at}, ${at})
                ON CONFLICT (project_id, channel_id, card_key) DO NOTHING`)

            const [row] = await db
                .update(cardMessage)
                .set({
                    leaseBy: lease.holder,
                    leaseUntil: iso(lease.until),
                    // Taking a card sends nothing, so it writes no mark (`markCardSend`). From the row as it was: a
                    // mark left by a lease another holder let lapse unrecorded goes to `lapsedSend`, in this
                    // same write, and stays there until a record clears it.
                    lapsedSend: sql`CASE WHEN ${cardMessage.leaseBy} <> ${lease.holder} AND ${cardMessage.leaseSend} IS NOT NULL THEN ${cardMessage.leaseSend} ELSE ${cardMessage.lapsedSend} END`
                })
                .where(
                    and(
                        eq(cardMessage.orgId, orgId),
                        eq(cardMessage.projectId, lease.projectId),
                        eq(cardMessage.channelId, lease.channelId),
                        eq(cardMessage.cardKey, lease.cardKey),
                        sql`(${cardMessage.leaseBy} IS NULL OR ${cardMessage.leaseBy} = ${lease.holder} OR ${cardMessage.leaseUntil} <= ${at})`
                    )
                )
                .returning()

            return row && toRow(row)
        },

        async markCardSend(scope: OrgScope, id: string, holder: string, send: string | null, until: Date) {
            const updated = await db
                .update(cardMessage)
                .set({ leaseUntil: iso(until), renderHash: null, ...(send !== null && { leaseSend: send }) })
                .where(
                    and(
                        eq(cardMessage.orgId, sameId(scope.orgId)),
                        eq(cardMessage.id, id),
                        eq(cardMessage.leaseBy, holder)
                    )
                )
                .returning({ id: cardMessage.id })

            return updated.length === 1
        },

        async recordCardMessage(scope: OrgScope, record: CardRecord) {
            const updated = await db
                .update(cardMessage)
                .set({
                    connectionId: record.connectionId,
                    updateMode: record.updateMode,
                    target: record.target,
                    channelMode: record.channelMode,
                    platformRef: record.platformRef === null ? null : JSON.stringify(record.platformRef),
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
                    updatedAt: iso(record.now)
                })
                .where(
                    and(
                        eq(cardMessage.orgId, sameId(scope.orgId)),
                        eq(cardMessage.id, record.id),
                        eq(cardMessage.leaseBy, record.holder)
                    )
                )
                .returning({ id: cardMessage.id })

            return updated.length === 1
        },

        async releaseCardMessage(scope: OrgScope, id: string, holder: string) {
            await db
                .update(cardMessage)
                .set({ leaseBy: null, leaseUntil: null, leaseSend: null })
                .where(
                    and(
                        eq(cardMessage.orgId, sameId(scope.orgId)),
                        eq(cardMessage.id, id),
                        eq(cardMessage.leaseBy, holder)
                    )
                )
        },

        async redrawIfRestored(scope: OrgScope, cardId: string, now: Date, jobSeed: string) {
            const card = sql`card_message.id = ${cardId} AND card_message.org_id = ${sameId(scope.orgId)}
                AND EXISTS (SELECT 1 FROM project WHERE id = card_message.project_id AND archived_at IS NULL)`

            await db.run(sqliteRedraws(card, jobSeed, now))
        },

        async listCardMessages(scope: OrgScope, projectId: string, cardKey: string) {
            const rows = await db
                .select()
                .from(cardMessage)
                .where(
                    and(
                        eq(cardMessage.orgId, sameId(scope.orgId)),
                        eq(cardMessage.projectId, projectId),
                        eq(cardMessage.cardKey, cardKey)
                    )
                )
                .orderBy(asc(cardMessage.channelId))

            return rows.map(toRow)
        }
    }
}
