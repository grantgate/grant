// SPDX-License-Identifier: Apache-2.0
// Checking a configuration compiles and searches its patterns on this process's one thread, and one just
// under the limit on them takes seconds. What runs that check for a person takes from one limit of theirs.

import type { Clock } from '@grantgate/core'
import { said } from '@grantgate/words'
import type { Context } from 'hono'
import { problem } from './problem.ts'
import { type RateLimit, rateLimit } from './rate-limit.ts'

/**
 * A person's checks in a minute, to each server process: validating a configuration, trying a draft,
 * exporting, checking or importing an export, publishing and approving, all counted together. The editor asks
 * once for each press of a button, the page of a draft that waits for approval once each time it is loaded or
 * its tab is shown again, and the setup checklist once for each change it has not checked yet.
 */
export const CHECKS_PER_MINUTE = 15

export const checkLimit = (clock: Clock): RateLimit =>
    rateLimit({ max: CHECKS_PER_MINUTE, windowMs: 60_000, clock })

export const tooManyChecks = (c: Context) =>
    problem(
        c,
        {
            status: 429,
            code: 'rate_limited',
            ...said('rate_limited.checks', {
                params: { max: CHECKS_PER_MINUTE },
                title: 'Too many checks',
                detail: `Validating, publishing, approving, trying a draft, exporting, checking or importing an export, and the setup checklist after a change share ${CHECKS_PER_MINUTE} calls a minute. Wait a minute, then try again.`
            })
        },
        { 'retry-after': '60' }
    )
