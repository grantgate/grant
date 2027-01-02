// SPDX-License-Identifier: Apache-2.0
// What became of the draft a write was made against, as the pages that write it say it: the configuration page,
// which adds what to do there, and the builder, whose bar shows the draft as it is now.

import { ApiError, type ConfigIssue } from './api.ts'
import type { SettingsErrorWord } from './error-words.ts'

/** What a save was refused for in the targets it wrote, each at its place; empty for any other error. */
export function refusedTargets(error: unknown): ConfigIssue[] {
    const refused = error instanceof ApiError && error.code === 'config.target_refused'

    return refused && Array.isArray(error.body.errors) ? (error.body.errors as ConfigIssue[]) : []
}

/** The sentence of a refusal about the draft, by its code; undefined for a refusal about something else. */
export function draftSentence({ code, body }: ApiError): SettingsErrorWord | undefined {
    // With a version, another draft than the one read is open.
    const another = body.draftVersion !== undefined

    switch (code) {
        case 'config.no_draft':
            return 'config.error.draftGone'
        case 'config.draft_discarded':
            return another ? 'config.error.closedDiscardedMore' : 'config.error.closedDiscarded'
        case 'config.draft_published':
            return another ? 'config.error.closedPublishedMore' : 'config.error.closedPublished'
        case 'config.draft_conflict':
            return another ? 'config.error.changedElsewhere' : 'config.error.noDraft'
        case 'config.pending_approval':
            return 'config.error.pending'
        // Of a write: only one that opens a draft names what was published, so it is a draft not started.
        case 'config.rebase_required':
            return 'config.error.rebaseStarting'
        case 'config.target_refused':
            return 'config.error.targetRefused'
        default:
            return undefined
    }
}

/** An error as the builder says it: a refusal about the draft in the dashboard's words, any other as it is. */
export function saidOfDraft(error: unknown): unknown {
    const key = error instanceof ApiError ? draftSentence(error) : undefined
    if (!key) return error

    const { status, code, body } = error as ApiError

    // What the server says to do speaks of its API, so it is left out.
    return Object.assign(new ApiError(status, code, '', undefined, body), { terms: { ns: 'settings', key } })
}
