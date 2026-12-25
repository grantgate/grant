// SPDX-License-Identifier: Apache-2.0
// A run of result mode `manual` that was sent to a provider: its workflow reports with the run token, and a
// person says how it went. Both through the API, after the real dispatch job.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    appFor,
    BASE,
    clock,
    exec,
    post,
    publish,
    requester,
    setUp,
    store,
    tearDown
} from './run-decision.fixtures.ts'
import {
    actionFor,
    connect,
    deliver,
    eventsOf,
    issued,
    log,
    queuedRun,
    run,
    startProviders,
    target,
    tokens
} from './run-dispatch-job.fixtures.ts'
import { readResultMode } from './run-dispatch-snapshot.ts'

beforeEach(async () => {
    await setUp()
    await startProviders()
})
afterEach(tearDown)

/** As a composition that mounts both the run callbacks and the routes for people. */
const app = () =>
    appFor(
        { runWork: { store, clock, log } },
        {
            runs: {
                results: store,
                resultMode: ({ orgId, id }) => readResultMode(store, { orgId }, id),
                tokens,
                clock: { now: () => store.databaseTime() },
                onResultIssue: () => {}
            }
        }
    )

async function sent(mode: 'manual' | 'callback') {
    const connection = await connect('http')
    const action = actionFor('http', connection, { result: { mode, timeout: '45m' } })
    const runId = await queuedRun(action)
    await deliver()
    return { runId, connection }
}

/** What the workflow sends with the token it was given. */
async function report(runId: string, body: object = {}) {
    const response = await app().request(`${BASE}/api/v1/runs/${runId}/finish`, {
        method: 'POST',
        headers: { authorization: `Bearer ${issued[0]}`, 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'succeeded', note: 'deployed', ...body })
    })
    return { http: response.status, ...((await response.json()) as { title?: string; detail?: string }) }
}

const finish = async (runId: string) =>
    (await post(app(), requester, `/${runId}/finish`, { status: 'failed' })).status
const statusEvents = async (runId: string) =>
    (await eventsOf(runId)).filter(([type]) => type === 'callback_event')

describe('a report by run token on a run a person finishes', () => {
    it('is noted and ends nothing, until the person has said how it went', async () => {
        const { runId } = await sent('manual')
        expect(await run(runId)).toMatchObject({ status: 'running' })

        expect(await report(runId)).toMatchObject({ http: 409, title: 'A person finishes this run' })

        expect(await run(runId)).toMatchObject({ status: 'running', result: null })
        expect(await statusEvents(runId)).toEqual([
            ['callback_event', { status: 'succeeded', note: 'deployed' }]
        ])
        expect(await finish(runId)).toBe(200)
        expect(await report(runId)).toMatchObject({
            http: 409,
            detail: expect.stringContaining('already recorded')
        })
        expect(await run(runId)).toMatchObject({ status: 'failed' })
        expect(await statusEvents(runId)).toHaveLength(1)
    })

    it('goes by the result mode the run was admitted with, not by a later publish', async () => {
        const { runId, connection } = await sent('manual')
        const later = actionFor('http', connection, { result: { mode: 'callback' } })
        await publish({ action: { guards: {}, ...later } })

        expect(await report(runId)).toMatchObject({ http: 409, title: 'A person finishes this run' })
        expect(await run(runId)).toMatchObject({ status: 'running' })
    })

    it('moves a run Grant was not sure it had sent to running', async () => {
        target.answer = () => new Response(null, { status: 502 })
        const { runId } = await sent('manual')
        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })
        expect(await finish(runId)).toBe(409)

        const links = [{ label: 'Logs', url: 'https://ci.example/1' }]
        const answered = await report(runId, { links })

        expect(answered).toMatchObject({ http: 409 })
        expect(answered.detail).toContain('so the run is now running')
        const started = await run(runId)
        expect(started).toMatchObject({
            status: 'running',
            dispatchUncertain: false,
            startedAt: expect.any(Date),
            executorState: { reportedLinks: links }
        })
        // Nothing looks for it any more: it is next due at its time limit.
        expect(started.nextReconcileAt).toEqual(started.timeoutAt)
        expect(await finish(runId)).toBe(200)
    })

    it.each(['release_revision = NULL', "inputs = 'not json'", "queued_at = 'soon'"])(
        'records nothing where the admission of the run cannot be read, with %s',
        async (damage) => {
            const { runId } = await sent('manual')
            exec(`UPDATE run SET ${damage}`)

            expect(await report(runId)).toMatchObject({ http: 503 })

            expect(await run(runId)).toMatchObject({ status: 'running', result: null })
            expect(await statusEvents(runId)).toEqual([])
        }
    )

    it('answers a report on an ended run whose admission cannot be read', async () => {
        const { runId } = await sent('manual')
        expect(await finish(runId)).toBe(200)
        exec('UPDATE run SET release_revision = NULL')

        expect(await report(runId)).toMatchObject({ http: 409 })
    })

    it('takes a run with no revision as never admitted', async () => {
        const { runId } = await sent('manual')
        exec('UPDATE run SET config_revision_id = NULL')

        expect(await report(runId)).toMatchObject({ http: 200 })
        expect(await run(runId)).toMatchObject({ status: 'succeeded' })
    })

    it('still ends a run whose result its workflow reports', async () => {
        const { runId } = await sent('callback')

        expect(await report(runId)).toMatchObject({ http: 200 })
        expect(await run(runId)).toMatchObject({ status: 'succeeded' })
    })
})
