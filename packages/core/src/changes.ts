// SPDX-License-Identifier: Apache-2.0
// The feed of one process (09 §10.2): what is told is heard at once by whoever listens here. Where several
// processes share a database, an adapter carries it between them.

import type { Change, ChangeFeed } from './ports.ts'

/** `failed` is told of a listener that threw, which keeps neither the others nor the teller from going on. */
export function createChangeFeed(failed: (error: unknown) => void = () => {}): ChangeFeed {
    const listeners = new Set<(change: Change) => void>()

    return {
        tell(change) {
            for (const heard of listeners) {
                try {
                    heard(change)
                } catch (error) {
                    failed(error)
                }
            }
        },
        listen(heard) {
            // A function of its own, so that the same one given twice is heard twice and stops once each.
            const own = (change: Change) => heard(change)
            listeners.add(own)

            return () => {
                listeners.delete(own)
            }
        },
        // Nothing lies between the teller and the listeners here.
        hearing: () => true
    }
}
