// SPDX-License-Identifier: Apache-2.0
// What a route can be asked about, held to what the server reads routes for.
import { RELEASE_STATUSES, RUN_STATUSES } from '@grantgate/config-model'
import { releaseCardEvent, runCardPlacements } from '@grantgate/core'
import { describe, expect, it } from 'vitest'
import { ROUTED_EVENTS, ROUTED_STATUSES } from './route-words.ts'

/** Every card a release or a run posts, which is what reads the routes, with the status it is read with. */
const posted = [
    ...RELEASE_STATUSES.flatMap((status) => {
        const event = releaseCardEvent(status)

        return event ? [{ event, status: status as string }] : []
    }),
    ...RUN_STATUSES.flatMap((status) =>
        [0, 1].flatMap((approvalsRequired) =>
            [true, false].flatMap((sent) =>
                runCardPlacements({ status, sent, approvalsRequired }).filter((placement) => placement.posts)
            )
        )
    )
]

describe('what a route can be asked about', () => {
    it('is every event the server reads routes for, and no other', () => {
        expect([...ROUTED_EVENTS].sort()).toEqual([...new Set(posted.map((each) => each.event))].sort())
    })

    it('is every status an event is read with, and no other', () => {
        expect([...ROUTED_STATUSES].sort()).toEqual([...new Set(posted.map((each) => each.status))].sort())
    })
})
