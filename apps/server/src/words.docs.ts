// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod'

export const words = z
    .strictObject({
        id: z.string(),
        params: z.record(z.string(), z.union([z.string(), z.number(), z.array(z.string())])).optional()
    })
    .meta({
        id: 'Words',
        description:
            'Which sentence is said beside it, by an id that does not change with its wording, and what that sentence names, so that it can be said in another language. The English beside it is always whole; a later version may add ids.'
    })
