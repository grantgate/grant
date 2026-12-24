// SPDX-License-Identifier: Apache-2.0
// How each setting of an executor is rendered when its run is sent (07 §11.6).

import type { ExecutorKind } from '@grantgate/config-model'
import type { Target } from '@grantgate/expression'

/**
 * How one setting of an executor is rendered, and whether it may refer to a secret: only the headers and the
 * credentials of an HTTP request may (D-18). `path` is what follows `executor.config`.
 */
export function executorFieldPolicy(
    kind: ExecutorKind,
    [field, sub]: readonly (string | number)[]
): { target: Target; secrets: boolean } {
    if (kind === 'http.request') {
        if (field === 'path') return { target: 'url', secrets: false }
        if (field === 'headers') return { target: 'header', secrets: true }
        if (field === 'auth') return { target: 'header', secrets: sub === 'secret' || sub === 'username' }
    }

    return { target: 'text', secrets: false }
}
