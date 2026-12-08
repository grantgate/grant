// SPDX-License-Identifier: Apache-2.0
// Typed REST client. The client in src/gen is generated from the server's OpenAPI document (09 §22.2).

export const API_BASE_PATH = '/api/v1'

export {
    type FetchLike,
    GrantApiError,
    type GrantContext,
    parseGrantContext,
    type RunLink,
    type RunResultStatus,
    reportRunEvent,
    reportRunFinish,
    toRunResultStatus
} from './run-callback.ts'
