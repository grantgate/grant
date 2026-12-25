// SPDX-License-Identifier: Apache-2.0
// What runs each type of job this server claims (09 §8.3).

import { RELEASE_CARD_JOB, RUN_CARD_JOB } from '@grantgate/core'
import { CONNECTION_HEALTH_JOB, healthCheckHandler } from './connection-health.ts'
import type { JobHandler } from './jobs.ts'
import { type ReleaseCardOptions, releaseCardHandler } from './release-cards.ts'
import { type RunCardOptions, runCardHandler } from './run-cards.ts'

/**
 * Earlier versions queued one of these with each announce, and nothing ran them. This finishes those still in
 * a database, so that job retention removes them. Nothing queues one now.
 */
export const LEFTOVER_ENRICH_JOB = 'release.enrich'

export function jobHandlers({
    runs,
    cards,
    health
}: {
    /** `composeRuns`' own. */
    runs: Readonly<Record<string, JobHandler>>
    cards: ReleaseCardOptions & RunCardOptions
    health: Parameters<typeof healthCheckHandler>[0]
}): Record<string, JobHandler> {
    return {
        ...runs,
        [CONNECTION_HEALTH_JOB]: healthCheckHandler(health),
        [RELEASE_CARD_JOB]: releaseCardHandler(cards),
        [RUN_CARD_JOB]: runCardHandler(cards),
        [LEFTOVER_ENRICH_JOB]: async () => {}
    }
}
