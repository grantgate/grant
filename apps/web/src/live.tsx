// SPDX-License-Identifier: Apache-2.0
// The one stream of a tab (live.ts), for the organization its session works in.

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { api, pinned } from './api.ts'
import { followChanges, gathered } from './live.ts'
import { readAgain, type Waiting } from './live-queries.ts'

/** Drawn once, beside the router. It asks nobody who is signed in: the pages do. */
export function Live() {
    const client = useQueryClient()
    const { data: me } = useQuery({ queryKey: ['me'], queryFn: api.me, enabled: false })
    const org = me?.workingOrganizationId
    const viewer = me?.user.id

    useEffect(() => {
        if (!org || !viewer) return
        const waiting: Waiting = new Map()
        const reading = gathered((events) => readAgain(client, org, events, waiting))
        const stop = followChanges({
            open: (signal) => fetch('/api/v1/events', { signal, headers: pinned(org, viewer) }),
            // Whatever changed before the stream was open was not told: its hello has all on screen read.
            heard: (event) => reading.push(event),
            refused: () => void client.invalidateQueries({ queryKey: ['me'] })
        })

        return () => {
            stop()
            reading.stop()
            for (const timer of waiting.values()) clearTimeout(timer)
        }
    }, [client, org, viewer])

    return null
}
