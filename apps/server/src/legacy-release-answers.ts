// SPDX-License-Identifier: Apache-2.0
// What the older release route answers, byte for byte (.plan/15 §7.5): each body is one of these objects,
// and JSON keeps the order of their keys.
//
// The written contract leaves three things open. They are chosen here, and only here:
// 1. The order of the checks: the secret, then `kind`, then the repository, then the tag.
// 2. How the expected tag patterns are joined: PATTERN_JOIN.
// 3. What an unexpected failure says: INTERNAL_ERROR, never the failure's own text.

export const PATTERN_JOIN = ' or '
export const INTERNAL_ERROR = 'internal error; see the server log'

export interface Answer {
    status: 200 | 400 | 401 | 404 | 408 | 413 | 429 | 503
    body: Record<string, unknown>
    /** For the log, in place of the body: an error's text can quote what was sent. */
    outcome: string
    /** Seconds. */
    retryAfter?: number
}

const failed = (outcome: string, error: string, status: Answer['status'] = 200): Answer => ({
    status,
    body: { ok: false, error },
    outcome
})

export const OFF: Answer = { status: 404, body: { error: 'not found' }, outcome: 'off' }
export const INVALID_JSON = failed('invalid_json', 'invalid json', 400)
export const UNAUTHORIZED = failed('unauthorized', 'unauthorized', 401)
export const UNKNOWN_KIND = failed('unknown_kind', 'unknown kind')
/** Only of a process that serves no run callbacks: nothing could be done with a run. */
export const DEPLOY_RESULT_NOT_TAKEN = failed(
    'deploy_result_not_taken',
    'deploy results are not taken by this Grant process. Send them to the address of the Grant web app.'
)
export const INTERNAL = failed('internal', INTERNAL_ERROR)

// The old contract has none of these four. Each makes `curl -f` fail, which is right.
export const TOO_SLOW = failed('too_slow', 'the body did not arrive in time', 408)
export const TOO_LARGE = failed('too_large', 'body too large', 413)
export const TOO_MANY: Answer = { ...failed('too_many', 'too many requests', 429), retryAfter: 60 }
export const BUSY: Answer = { ...failed('busy', 'busy, try again', 503), retryAfter: 5 }

/**
 * A `release-ready` that was taken: a success posts a card, anything else a failure. `none` when no card comes,
 * which the old contract has no word for: nothing is called posted that is not.
 */
export const posted = (what: 'card' | 'failure' | 'none'): Answer => ({
    status: 200,
    body: { ok: true, posted: what },
    outcome: what
})

export const notDeployed = (repository: string) =>
    failed('unknown_repository', `${repository} is not a repository this app deploys`)

export const notARelease = (tag: string, repository: string, patterns: string[]) =>
    failed(
        'unknown_tag',
        `"${tag}" does not name a release of ${repository}. Expected ${patterns.join(PATTERN_JOIN)}`
    )

/** Why this announcement was not taken, in words meant for whoever runs the pipeline. */
export const refused = (message: string) => failed('refused', message)

/** A `deploy-result` that was recorded, now or before. `outcome` says where, for the log. */
export const recorded = (outcome: 'run_ended' | 'run_noted' | 'external_result' | 'repeated'): Answer => ({
    status: 200,
    body: { ok: true },
    outcome
})
