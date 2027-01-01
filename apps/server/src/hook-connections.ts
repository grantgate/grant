// SPDX-License-Identifier: Apache-2.0
// The connection an event at `/hooks/{connectionId}` is for. It is the first read of a request, made before
// anything of it is checked, so it has a limit of its own. What was last read of each connection is kept for
// when the store gives no answer: to check a request and say that it could not be checked, and nothing else.

import type { ConnectionStore, InboundConnection } from '@grantgate/db'
import { errorFields } from './error-text.ts'
import { within } from './within.ts'

/** How long a request waits for its connection before it is answered without it. */
const READ_MS = 3000
/** Ids are those of rows, so this is not met in use: it bounds the memory whatever they are. */
const KEPT = 1000

export interface HookConnection {
    /** As read for this request; where that gave no answer, as last read while it was served. */
    connection: InboundConnection | undefined
    /** Set where the read gave no answer, with what may be logged of why. */
    unread?: object
}

export function hookConnections(store: Pick<ConnectionStore, 'getInboundConnection'>) {
    /** `order` is that of the reads by when they began. A connection that is no longer served holds none. */
    const kept = new Map<string, { connection: InboundConnection | undefined; order: number }>()
    let reads = 0

    function keep(id: string, found: InboundConnection | undefined, order: number) {
        const known = kept.get(id)

        // A slow read that ends after a later one has seen less than it. And an id that never named a
        // connection is not held on to: anyone can send one.
        if ((known?.order ?? 0) > order || (!known && !found)) return

        // Anew at the end, so that the one dropped when there are too many is the one read longest ago.
        kept.delete(id)
        if (kept.size >= KEPT) kept.delete(kept.keys().next().value as string)
        kept.set(id, { connection: found?.status === 'disabled' ? undefined : found, order })
    }

    return async (id: string, signal: AbortSignal): Promise<HookConnection> => {
        const order = ++reads
        let unread: object = { reason: 'late' }

        try {
            const answer = await within(READ_MS, signal, () =>
                store.getInboundConnection(id).then((found) => {
                    // Also when it ends late: a connection found gone or disabled then is not served after.
                    keep(id, found, order)

                    return { found }
                })
            )

            if (answer) return { connection: answer.found }
        } catch (error) {
            unread = { reason: 'failed', ...errorFields(error) }
        }

        return { connection: kept.get(id)?.connection, unread }
    }
}
