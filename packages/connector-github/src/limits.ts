// SPDX-License-Identifier: Apache-2.0
// Limits of the github.workflow_dispatch executor (.plan/11 §17.4).

export const GRANT_CONTEXT_INPUT = 'grant_context'
export const MAX_INPUTS = 25
/** Grant's own limit, below GitHub's, for every input key and value together. */
export const MAX_INPUT_BYTES = 60 * 1024
