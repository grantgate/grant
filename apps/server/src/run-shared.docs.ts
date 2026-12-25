// SPDX-License-Identifier: Apache-2.0
// The shapes of a run that more than one route module answers with.

import { RUN_STATUSES } from '@grantgate/config-model'
import { z } from 'zod'

export const run = z.strictObject({
    id: z.string(),
    number: z.int(),
    status: z.enum(RUN_STATUSES),
    version: z.int()
})

export const runAnswer = z.strictObject({ run })
