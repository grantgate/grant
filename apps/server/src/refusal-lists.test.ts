// SPDX-License-Identifier: Apache-2.0
// A connector may not import core, so GitHub's keeps a list of its own of what refuses a dispatch.

import { DISPATCH_REFUSALS } from '@grantgate/connector-github'
import { isPlainRefusal } from '@grantgate/core'
import { describe, expect, it } from 'vitest'

/** Plain refusals that are worded elsewhere (401, 403, 404, 410, 413, 429), and a proxy's own (407). */
const NOT_WORDED_AS_GITHUBS = [401, 403, 404, 407, 410, 413, 429]

describe('what GitHub’s connector words as a refusal of the workflow', () => {
    it('is every plain refusal of core’s but those named here', () => {
        const plain = Array.from({ length: 100 }, (_, at) => 400 + at).filter(isPlainRefusal)

        expect(plain).toEqual(expect.arrayContaining(NOT_WORDED_AS_GITHUBS))
        expect([...DISPATCH_REFUSALS].sort((a, b) => a - b)).toEqual(
            plain.filter((status) => !NOT_WORDED_AS_GITHUBS.includes(status))
        )
    })
})
