// SPDX-License-Identifier: Apache-2.0
// Which environments a release has reached, as the server says it: the real SQLite store.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    answer,
    appFor,
    BASE,
    clock,
    exec,
    ids,
    post,
    publish,
    releaseId,
    requester,
    rev,
    rows,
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

/** A rule that reads where the release is, and holds nothing back. */
const staged = {
    id: 'staged',
    name: 'Staging first',
    when: "release.deployments.staging.status != 'succeeded'",
    // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then`
    then: { recommend: 'ship' },
    reason: 'Read where the release is.'
}

describe('a press while runs of the release start and end', () => {
    /**
     * A press for production whose first `moves` writes each find that a staging run of the release has
     * ended otherwise since the press was judged.
     */
    async function press(moves: number, rules: object[] = [staged]) {
        await publish({
            environments: [production],
            action: { availability: { releaseTypes: ['web'], environments: ['staging', 'production'] } },
            rules
        })
        const other = await waiting()
        const came = (status: string) =>
            exec(
                "UPDATE run SET status = ?, callback_token_hash = 'h', finished_at = ? WHERE id = ?",
                status,
                '2026-01-05T09:30:00.000Z',
                other
            )
        came('failed')
        let writes = 0
        const app = appFor({
            runStart: {
                store: {
                    ...store,
                    createRun: (...write: Parameters<typeof store.createRun>) => {
                        writes += 1
                        if (writes <= moves) came(writes % 2 ? 'timed_out' : 'failed')
                        return store.createRun(...write)
                    }
                },
                clock,
                ids
            }
        })
        const answered = await answer(
            post(
                app,
                requester,
                '',
                { releaseId, releaseRevision: 1, rev, actionId: 'ship', environmentId: 'production' },
                { 'idempotency-key': ids.next(), 'x-grant-confirm': 'yes' }
            )
        )

        return { ...(answered as typeof answered & { detail?: string }), writes }
    }
    const runs = () => rows('SELECT id FROM run').length

    it('is judged again and gets through, however many runs started before it', async () => {
        expect(await press(2)).toMatchObject({ http: 201, writes: 3 })
        expect(runs()).toBe(2)
    })

    it('gives up after three judgements, saying what to do, and writes nothing', async () => {
        const answered = await press(100)

        expect(answered).toMatchObject({ http: 503, code: 'run.snapshot_unavailable', writes: 3 })
        expect(answered.detail).toContain('send the same request with the same idempotency key again')
        expect(runs()).toBe(1)
    })

    it('is not held to the runs where no condition reads them', async () => {
        expect(await press(100, [])).toMatchObject({ http: 201, writes: 1 })
    })
})
