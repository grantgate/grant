// SPDX-License-Identifier: Apache-2.0
// Cards Grant posted to channels (.plan/10 §10.1). A card job leases the card before it posts or updates it,
// and reads what it shows only once it holds the lease: one job at a time, so a card is never posted twice,
// and the last job to hold it shows the newest state, never an older one over it.

import type { OrgScope } from '@grantgate/core'

export type CardUpdateMode = 'in_place' | 'thread' | 'new'

export interface CardMessageRow {
    id: string
    orgId: string
    projectId: string
    channelId: string
    connectionId: string
    cardKey: string
    updateMode: CardUpdateMode
    releaseId: string | null
    threadKey: string | null
    /** The platform's reference to the message (11 `MessageRef`); null until it is first posted. */
    platformRef: Record<string, string> | null
    lastEvent: string | null
    /** How many times it was posted or updated. */
    seq: number
    configRevisionId: string | null
    createdAt: Date
    updatedAt: Date
}

export interface CardLease {
    /** Used only when the card has no row yet. */
    id: string
    projectId: string
    channelId: string
    cardKey: string
    connectionId: string
    updateMode: CardUpdateMode
    releaseId: string | null
    /** The card job: only it may record what it posted, or give the lease up. */
    holder: string
    now: Date
    until: Date
}

export interface CardRecord {
    id: string
    holder: string
    connectionId: string
    updateMode: CardUpdateMode
    platformRef: Record<string, string>
    threadKey: string | null
    lastEvent: string
    configRevisionId: string
    now: Date
}

export interface CardMessageStore {
    /**
     * The card, leased to `holder` until `until`: created (not posted yet) when it has no row. Undefined while
     * another holder's lease runs.
     */
    leaseCardMessage(scope: OrgScope, lease: CardLease): Promise<CardMessageRow | undefined>
    /** What was posted or updated, one `seq` up, and the lease released. False when the lease is not the holder's. */
    recordCardMessage(scope: OrgScope, record: CardRecord): Promise<boolean>
    /** Gives the lease up without recording anything (nothing was posted, or posting failed). */
    releaseCardMessage(scope: OrgScope, id: string, holder: string): Promise<void>
    /** A project's cards of one key, by channel: for tests and the release page. */
    listCardMessages(scope: OrgScope, projectId: string, cardKey: string): Promise<CardMessageRow[]>
}
