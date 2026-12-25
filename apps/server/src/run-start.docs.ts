// SPDX-License-Identifier: Apache-2.0

import type { RouteDoc } from './api-docs.ts'
import { runAnswer } from './run-shared.docs.ts'

export const startRun: RouteDoc = {
    id: 'startRun',
    summary: 'Ask to run an action on a release.',
    caller: 'member',
    answers: { 200: runAnswer, 201: runAnswer },
    headers: [
        {
            name: 'Idempotency-Key',
            description: 'A UUID made for this request. Sending both again answers with the same run.',
            required: true,
            schema: { type: 'string', format: 'uuid' }
        },
        {
            name: 'X-Grant-Confirm',
            description:
                "Required when the action or environment asks to confirm, or a project rule warns about the action: `yes`, or for a typed confirmation (a warning always asks for one) the environment's name (the release's tag when the action has none). A header holds ASCII only, so a name with other characters is sent as a JSON string, quotes included, with \\uXXXX escapes: the 428 that asks for it gives that as `headerValue`."
        }
    ]
}
