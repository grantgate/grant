// SPDX-License-Identifier: Apache-2.0

import type { Guardrails } from '@grantgate/config-model'

/** 12 §16: what an organization enforces until its own guardrails are stored. */
export const DEFAULT_GUARDRAILS: Guardrails & { requireApprovalForProtectedScope: boolean } = {
    minApprovalsOnProtected: 1,
    preventSelfApprovalOnProtected: true,
    requireApprovalForProtectedScope: true
}
