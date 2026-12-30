// SPDX-License-Identifier: Apache-2.0
// Which environments a release has reached, as the server says it: the real SQLite store.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    appFor,
    BASE,
    clock,
    exec,
    ids,
    publish,
    releaseId,
    requester,
    setUp,
    store,
    tearDown,
    waiting
} from './run-decision.fixtures.ts'

const production = { id: 'production', name: 'Production' }
const nowhere = { status: null, runNumber: null, finishedAt: null }

beforeEach(setUp)
afterEach(tearDown)

const release = async () => {
    const app = appFor({ projects: { store, clock, ids, releases: store } })
    const response = await app.request(`${BASE}/api/v1/releases/${releaseId}`, {
        headers: { cookie: `__Host-grant_session=${requester}` }
    })
    expect(response.status).toBe(200)

    return (await response.json()) as { deployments: Record<string, unknown> }
}

describe('a release read', () => {
    it('says where the release has been deployed, by the environments that are published', async () => {
        expect((await release()).deployments).toEqual({ staging: nowhere })

        await publish({ environments: [production] })
        const run = await waiting()
        expect((await release()).deployments).toEqual({ staging: nowhere, production: nowhere })

        const finishedAt = '2026-01-05T09:30:00.000Z'
        exec(
            "UPDATE run SET status = 'succeeded', callback_token_hash = 'h', finished_at = ? WHERE id = ?",
            finishedAt,
            run
        )

        expect((await release()).deployments).toEqual({
            staging: { status: 'succeeded', runNumber: 1, finishedAt },
            production: nowhere
        })
    })
})
