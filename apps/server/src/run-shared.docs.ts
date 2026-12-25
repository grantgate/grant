// SPDX-License-Identifier: Apache-2.0
// The shapes of a run that more than one route module answers with.

import { RUN_STATUSES } from '@grantgate/config-model'
import { z } from 'zod'
import type { Errors } from './api-docs.ts'

export const run = z.strictObject({
    id: z.string(),
    number: z.int(),
    status: z.enum(RUN_STATUSES),
    version: z.int()
})

export const runAnswer = z.strictObject({ run })

/** Of a signed-in person's writes on a run. */
export const acting: Errors = {
    403: ['auth.forbidden'],
    404: ['not_found'],
    429: ['rate_limited'],
    503: ['auth.clock_skew', 'run.busy', 'run.snapshot_unavailable', 'run.write_unconfirmed']
}
