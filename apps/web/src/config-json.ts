// SPDX-License-Identifier: Apache-2.0

import { LIMITS, walkJson } from '@grantgate/config-model'
import { ApiError } from './api.ts'

/** JSON.parse can yield Infinity, which JSON.stringify would silently send as null. */
export function requireFiniteConfigNumbers(document: unknown): void {
    let error: string | undefined
    walkJson(document, (value, path) => {
        // Allow one extra level for the document inside an export envelope.
        if (value !== null && typeof value === 'object' && path.length > LIMITS.depth + 1) {
            error = 'The JSON is nested too deeply. Flatten it and try again.'
            return 'stop'
        }
        if (typeof value === 'number' && !Number.isFinite(value)) {
            error =
                'A number is outside the supported JSON range. Replace it with a finite number and try again.'
            return 'stop'
        }
    })
    if (error) throw new ApiError(0, 'json', error)
}
