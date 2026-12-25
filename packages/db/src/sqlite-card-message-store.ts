// SPDX-License-Identifier: Apache-2.0
// CardMessageStore on SQLite, shared by better-sqlite3 and D1 (.plan/10 §10.1). Nothing here may import Node
// APIs: the D1 entry bundles this file for Workers.

import type { OrgScope } from '@grantgate/core'
import { and, asc, eq, sql } from 'drizzle-orm'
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
