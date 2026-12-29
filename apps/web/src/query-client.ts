// SPDX-License-Identifier: Apache-2.0
// The dashboard's queries, as the app and its page tests both run them.

import { QueryCache, QueryClient } from '@tanstack/react-query'
import { ApiError, retryUnlessRefused } from './api.ts'

/**
 * Queries try again only when asking again may help (`retryUnlessRefused`). A read refused because the
 * session is someone else's now, or works in another organization than the page (09 D-09.27), has the gate
 * check who is signed in, so the page stops and says why, whichever query met it first.
 */
export function createQueryClient(options: { retryDelay?: number } = {}) {
    const client: QueryClient = new QueryClient({
        queryCache: new QueryCache({
            onError: (error) => {
                if (
                    error instanceof ApiError &&
                    (error.code === 'auth.organization_changed' || error.code === 'auth.session_changed')
                ) {
                    void client.invalidateQueries({ queryKey: ['me'] })
                }
            }
        }),
        defaultOptions: {
            queries: {
                retry: retryUnlessRefused,
                ...(options.retryDelay !== undefined && { retryDelay: options.retryDelay })
            },
            mutations: {
                // A press is sent as it is made, or fails. One held while offline would be sent by itself
                // once the network is back, maybe hours later and with nobody there.
                networkMode: 'always'
            }
        }
    })

    return client
}
