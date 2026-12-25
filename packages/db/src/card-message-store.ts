// SPDX-License-Identifier: Apache-2.0
// Cards Grant posted to channels (.plan/10 §10.1). A card job leases the card before it posts or updates it,
// and reads what it shows only once it holds the lease: one job at a time, so a card is never posted twice,
// and the last job to hold it shows the newest state, never an older one over it.

import type { CardUpdateMode, ChannelMode } from '@grantgate/config-model'
import type { OrgScope } from '@grantgate/core'

export type { CardUpdateMode }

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
    /** The channel's target and mode it was posted to: moved elsewhere, it is posted anew. */
    target: string | null
    channelMode: ChannelMode | null
    /**
     * The platform's reference to the message (11 `MessageRef`). Null until it is posted, and also when a post
     * may have reached the platform without saying where: `lastEvent` then says which event it carried.
     */
    platformRef: Record<string, string> | null
    lastEvent: string | null
    /** How many times a card job sent it (posted, updated, or posted without a reply saying where). */
    seq: number
    /** The release row version and configuration revision it was last sent from. */
    releaseVersion: number | null
    releaseRevision: number | null
    configRevisionId: string | null
    /**
     * What a previous holder had marked as being sent (`markCardSend`) when its lease lapsed without a record:
     * it may be there, sent by a holder that could not record it (or that stopped just before sending). Kept
     * until a record.
     */
    lapsedSend: string | null
    /** The run whose news the card shows; null while it shows its release's. */
    runId: string | null
    /**
     * What was last sent and recorded, as the caller spells it (opaque to the store), so that a job may leave a
     * card that says that already. Null when what the card shows is not known: every send clears it first
     * (`markCardSend`), and only its record writes it.
     */
    renderHash: string | null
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
    /**
     * One run of a card job, unlike that of any other run, a retry of the same job included: only it may mark
     * or record what it sends, or give the lease up, and it may take its own lease again. Any other run waits
     * for the lease to lapse, so it never sends beside one still running.
     */
    holder: string
    now: Date
    until: Date
}

export interface CardRecord {
    id: string
    holder: string
    connectionId: string
    updateMode: CardUpdateMode
    target: string
    channelMode: ChannelMode
    /** Null when the post may have reached the platform but it did not say where (see `CardMessageRow`). */
    platformRef: Record<string, string> | null
    threadKey: string | null
    lastEvent: string
    releaseVersion: number
    releaseRevision: number
    configRevisionId: string
    /** As `CardMessageRow` has them; null when left out. */
    runId?: string | null
    renderHash?: string | null
    now: Date
}

export interface CardMessageStore {
    /**
     * The card, leased to `holder` until `until`: created (not posted yet) when it has no row. Undefined while
     * another holder's lease runs.
     */
    leaseCardMessage(scope: OrgScope, lease: CardLease): Promise<CardMessageRow | undefined>
    /**
     * Says what the holder is about to send, as the caller spells it (opaque to the store), and leases the
     * card to it until `until`. False when the lease is another's: the holder may then not send. `send` is
     * null for what is safe to send again, such as an edit: nothing is marked, and only the lease is kept.
     * Either way what the card shows is from here on not known, and `renderHash` is cleared.
     */
    markCardSend(
        scope: OrgScope,
        id: string,
        holder: string,
        send: string | null,
        until: Date
    ): Promise<boolean>
    /** What was posted or updated, one `seq` up, and the lease released. False when the lease is not the holder's. */
    recordCardMessage(scope: OrgScope, record: CardRecord): Promise<boolean>
    /** Gives the lease up without recording anything (nothing was posted, or posting failed). */
    releaseCardMessage(scope: OrgScope, id: string, holder: string): Promise<void>
    /**
     * For a card just drawn for an archived project: queues, in one write, the job that draws it again, if the
     * project is not archived by now. A restore made while the card was being sent did not see it. `jobSeed`, an
     * id from the IdGenerator, names the job.
     */
    redrawIfRestored(scope: OrgScope, cardId: string, now: Date, jobSeed: string): Promise<void>
    /** A project's cards of one key, by channel: for tests and the release page. */
    listCardMessages(scope: OrgScope, projectId: string, cardKey: string): Promise<CardMessageRow[]>
}
