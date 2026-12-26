// SPDX-License-Identifier: Apache-2.0

import { exportEnvelopeSchema } from '@grantgate/config-model'
import type { RouteDoc } from './api-docs.ts'

export const exportProject: RouteDoc = {
    id: 'exportProject',
    summary: "Export a project's published configuration.",
    caller: 'member',
    answers: { 200: exportEnvelopeSchema },
    answerHeaders: ['x-grant-revision'],
    errors: {
        403: ['auth.forbidden'],
        404: ['not_found'],
        409: ['export.invalid', 'export.revision_changed', 'project.not_published'],
        422: ['export.invalid'],
        429: ['rate_limited']
    },
    refusalHeaders: [{ status: 429, code: 'rate_limited', name: 'Retry-After' }]
}
