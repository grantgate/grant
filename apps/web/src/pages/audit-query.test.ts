// SPDX-License-Identifier: Apache-2.0
// The audit log's query is the viewer's, and a project's page reads no project filter of the address.
import { describe, expect, it } from 'vitest'
import { auditQueryKey, readProjectAuditSearch } from './audit-search.ts'

describe('the audit query and its address', () => {
    it('keeps each viewer’s rows apart', () => {
        expect(auditQueryKey('u-1', 'o-1', 'web', {})).toEqual(['audit', 'u-1', 'o-1', 'web', {}])
        expect(auditQueryKey('u-2', 'o-1', 'web', {})).not.toEqual(auditQueryKey('u-1', 'o-1', 'web', {}))
    })

    it('reads no project filter on a project’s own page', () => {
        expect(readProjectAuditSearch({ project: 'api', action: 'run.started' })).toEqual({
            action: 'run.started'
        })
        expect(readProjectAuditSearch({ project: 'api', from: '2026-12-01' })).toEqual({
            from: '2026-12-01'
        })
    })
})
