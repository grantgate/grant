// SPDX-License-Identifier: Apache-2.0
// Every type of job Grant queues is run by this server: one without a handler would stay queued for ever.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JOB_TYPES, type JobType } from '@grantgate/core'
import { openSqlite } from '@grantgate/db'
import { describe, expect, it } from 'vitest'
import { jobHandlers, LEFTOVER_ENRICH_JOB } from './job-handlers.ts'
import { createJobRunner } from './jobs.ts'
import { composeRuns } from './run-composition.ts'

/** The handlers of a server that runs jobs. Making them reads nothing of what they are given. */
function handlers() {
    const none = {} as never
    const runs = composeRuns({
        role: 'worker',
        store: none,
        runtime: none,
        clock: none,
        ids: none,
        log: none
    })

    return jobHandlers({ runs: runs.handlers, cards: none, health: none })
}

describe('the job handlers', () => {
    it('run every type of job that may be queued', () => {
        const run = handlers()

        expect(JOB_TYPES.filter((type) => !Object.hasOwn(run, type))).toEqual([])
    })

    it('finish a job an earlier version left queued, so that retention removes it', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'grant-jobs-'))
        const store = openSqlite(join(dir, 'grant.db'))
        const now = new Date('2026-12-10T08:00:00Z')

        try {
            await store.enqueue({
                id: '0190a000-0000-7000-8000-000000000001',
                orgId: null,
                type: LEFTOVER_ENRICH_JOB as JobType,
                payload: { releaseId: 'r1', revision: 1 },
                runAt: now
            })
            const runner = createJobRunner({
                store,
                handlers: handlers(),
                worker: 'w1',
                concurrency: 1,
                pollMs: 10,
                clock: { now: () => now },
                log: { warn: () => {}, error: () => {} }
            })

            expect(await runner.poll()).toBe(1)
            await runner.idle()

            expect(await store.listJobs()).toMatchObject([{ status: 'succeeded' }])
        } finally {
            await store.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })
})
