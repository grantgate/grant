// SPDX-License-Identifier: Apache-2.0
// CardMessageStore on Postgres (.plan/10 §10.1). Ids are uuid columns: anything else is not found, as on
// SQLite and D1.

import type { OrgScope } from '@grantgate/core'
import { and, asc, eq, sql } from 'drizzle-orm'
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
