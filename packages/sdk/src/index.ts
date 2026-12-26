// SPDX-License-Identifier: Apache-2.0
// Typed REST client, written by hand, for what CI calls. No client is generated from the server's OpenAPI
// document yet (09 §22.2).

export { API_BASE_PATH, type FetchLike, GrantApiError } from './http.ts'
export {
    type AnnouncedRelease,
    type AnnounceOutcome,
    type AnnounceStatus,
    announceRelease,
    type GrantTarget,
    grantBaseUrl,
    type ReleaseAnnouncement
} from './releases.ts'
export {
    type GrantContext,
    parseGrantContext,
    type RunLink,
    type RunResultStatus,
    reportRunEvent,
    reportRunFinish,
    toRunResultStatus
} from './run-callback.ts'
