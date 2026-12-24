// SPDX-License-Identifier: Apache-2.0
// What PostgreSQL's dispatch claim and state read answer without asking, against a stub database. A uuid, int4
// or text column refuses such a value with an error, where SQLite and D1 only find no row.

import type { DispatchEvidence } from '@grantgate/core'
import { describe, expect, it, vi } from 'vitest'
import { createPgStore, type PgDb } from './pg-store.ts'

const id = '0193d1f2-7a00-7000-8000-0000000000c1'

const evidence: DispatchEvidence = {
    orgId: id,
    projectId: id,
    releaseId: id,
    releaseRevision: 1,
    releaseRowVersion: 1,
    actionId: 'ship',
    environmentId: null,
    publishedRevisionId: id,
    rerun: 'always',
    connection: { id, rowVersion: 1 }
}

const target: [string, Partial<DispatchEvidence>][] = [
    ['a release id that is none', { releaseId: 'release-1' }],
    ['a revision number past int4', { releaseRevision: 2 ** 31 }],
    ['a revision number that is not whole', { releaseRevision: 1.5 }],
    ['an action id with a NUL', { actionId: 'ship\u0000' }],
    ['an environment id with a lone surrogate', { environmentId: '\uD800' }]
]

function stub() {
    const asked = vi.fn(async () => {
        throw new Error('the database was asked')
    })
    return { asked, store: createPgStore({ transaction: asked, execute: asked } as unknown as PgDb) }
}

describe('PostgreSQL dispatch values no column holds', () => {
    it.each<[string, Partial<DispatchEvidence>]>([
        ...target,
        ['a row version past int4', { releaseRowVersion: 2 ** 31 }],
        ['a connection version past int4', { connection: { id, rowVersion: 2 ** 31 } }]
    ])('takes no claim on %s', async (_case, change) => {
        const { asked, store } = stub()
        const claim = { id, from: ['queued' as const], to: 'queued' as const, now: new Date(0) }

        expect(await store.transition({ ...claim, evidence: { ...evidence, ...change } })).toBe(false)
        expect(asked).not.toHaveBeenCalled()
    })

    it.each(target)('knows nothing of a run for %s', async (_case, change) => {
        const { asked, store } = stub()

        expect(
            await store.getDispatchState({ orgId: id }, { runId: id, ...evidence, ...change })
        ).toBeUndefined()
        expect(asked).not.toHaveBeenCalled()
    })
})
