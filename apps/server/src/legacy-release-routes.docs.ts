// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'

/** The route reads this for itself, and records a failed build whatever it holds: only the document types it. */
const said = (type: 'string' | 'array', description: string) =>
    z.unknown().optional().meta({ type, description })

export const releaseReady = z.looseObject({
    secret: z.string().describe('The shared secret of the older release route.'),
    kind: z.literal('release-ready').describe('`deploy-result` is not taken yet.'),
    repository: z.string().describe('The repository, as the settings of the route name it.'),
    release_tag: z.string(),
    status: said('string', '`success`. Anything else records a failed build.'),
    artifact: said('string', 'What was built, such as an image reference.'),
    commit_sha: said('string', 'The commit that was built.'),
    release_url: said('string', 'A page about the build.'),
    run_url: said(
        'string',
        'The pipeline run. Kept as `buildUrl` of the release, which no field reads here; one that is not an `https` URL, or that has a user name or password, is left out.'
    ),
    changes: said(
        'array',
        'What is in the release: a message for each, or entries as `changes` of the announce route. Kept as those, with the first line of a message and no email address; an empty list changes nothing. The first 5,000 are read, and no field reads them here.'
    ),
    authors: said(
        'array',
        'Who wrote the release: `{ name, commits }` for each, `login` besides. Kept as `authors` of the announce route, with no email address; an empty list changes nothing.'
    )
})

export const taken = z.strictObject({
    ok: z.literal(true),
    posted: z.enum(['card', 'failure', 'none'])
})

const declined = z.strictObject({ ok: z.literal(false), error: z.string() })

export const announce: RouteDoc = {
    id: 'announceOlderRelease',
    summary:
        'Take a build from a pipeline of the older release bot, in its payload. The shared secret in the body is the only credential. A build that is not taken may be answered 200 with `ok: false`.',
    caller: 'sharedSecret',
    answers: { 200: z.union([taken, declined]) },
    ownRefusals: {
        body: z.strictObject({ ok: z.literal(false).optional(), error: z.string() }),
        statuses: {
            400: 'The body is not JSON, or did not all arrive.',
            401: 'The secret does not match.',
            404: 'The older release route is off on this instance.',
            408: 'The body did not arrive in time.',
            413: 'The body is too large.',
            429: 'Too many requests.',
            503: 'Grant is busy.'
        },
        retryAfter: [429, 503]
    }
}
