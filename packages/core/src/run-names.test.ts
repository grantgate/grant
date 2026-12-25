// SPDX-License-Identifier: Apache-2.0
// The names a run's templates read. That they are the ones a run renders is checked in apps/server.

import { CONTEXTS } from '@grantgate/expression'
import { describe, expect, it } from 'vitest'
import { RUN_NAMES, UNRECORDED_RELEASE_FACTS } from './run-names.ts'

describe('RUN_NAMES', () => {
    it.each(['mapping', 'executor.config'] as const)('has the namespaces %s may read', (context) => {
        // A secret is read by name where it is allowed, never rendered.
        expect(Object.keys(RUN_NAMES).sort()).toEqual(
            CONTEXTS[context].filter((namespace) => namespace !== 'secrets').sort()
        )
    })

    it('says which release facts a run does not have, as a condition names them', () => {
        expect([...UNRECORDED_RELEASE_FACTS].sort()).toEqual([
            'authors',
            'buildUrl',
            'changedPaths',
            'changes',
            'changesTruncated',
            'commit.message',
            'deployments',
            'pullRequests',
            'succeededEnvironments'
        ])
    })
})
