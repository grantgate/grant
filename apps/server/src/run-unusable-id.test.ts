// SPDX-License-Identifier: Apache-2.0
// An account id that is not stored the way Grant writes ids, as imported data may hold one on SQLite and D1:
// capitals, or no UUID at all. Grant matches ids as stored and no write takes such a one, so the person is told
// that sending it again will not help, and what still ends the run.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    answer,
    appFor,
    approver,
    clock,
    ids,
    person,
    post,
    publish,
    releaseId,
    requester,
    requestTime,
    rev,
    rows,
    sessions,
    setUp,
    start,
    store,
    tearDown,
    votes,
    waiting
} from './run-decision.fixtures.ts'
import { deliver, log, logs, queuedRun, run, startProviders, tokens } from './run-dispatch-job.fixtures.ts'
import { readResultMode } from './run-dispatch-snapshot.ts'

beforeEach(async () => {
    await setUp()
    await startProviders()
})
afterEach(tearDown)

const shouting = () => `ABCD${ids.next().slice(4)}`.toUpperCase()
const unusable: [string, () => string][] = [
    ['holds capitals', shouting],
    ['is no UUID', () => 'imported-account']
]

function app() {
    const runs = {
        results: store,
        tokens,
        clock: { now: () => store.databaseTime() },
        onResultIssue: () => {},
        resultMode: (at: { orgId: string; id: string }) => readResultMode(store, { orgId: at.orgId }, at.id)
    }
    return appFor({ runDecisions: { store, clock, ids, log }, runWork: { store, clock, log } }, { runs })
}

async function send(user: string, runId: string, verb: string, body: object = {}) {
    const response = await post(app(), user, `/${runId}/${verb}`, body)

    return {
        http: response.status,
        retryAfter: response.headers.get('retry-after'),
        ...((await response.json()) as { code?: string; detail?: string; run?: { status: string } })
    }
}

const status = (runId: string) => rows(`SELECT status, version FROM run WHERE id = '${runId}'`)[0]
const events = (runId: string) => rows(`SELECT id FROM run_event WHERE run_id = '${runId}'`).length

/** What the log says of a refusal: the run, and no id of a person. */
const logged = (runId: string) => ({
    fields: { runId },
    message: expect.stringContaining('an account id is not as Grant writes ids')
})

describe.each(unusable)('a person whose own id %s', (_, id) => {
    it.each<[string, object, string]>([
        ['approve', {}, 'Meanwhile another approver can decide on the run'],
        ['reject', { comment: 'No' }, 'Meanwhile another approver can decide on the run'],
        ['cancel', {}, 'or whoever asked for the run if that was not you.']
    ])('is told that no try of %s will help, and nothing is written', async (verb, body, meanwhile) => {
        const runId = await waiting()
        const imported = person('owner', { id: id() })
        const before = status(runId)
        const written = events(runId)

        for (let attempt = 0; attempt < 2; attempt++) {
            const answered = await send(imported, runId, verb, body)

            expect(answered).toMatchObject({ http: 409, code: 'run.unusable_id', retryAfter: null })
            expect(answered.detail).toContain('is not stored the way Grant writes ids')
            expect(answered.detail).toContain(meanwhile)
            expect(answered.detail).not.toContain(imported)
        }
        expect(status(runId)).toEqual(before)
        expect(events(runId)).toBe(written)
        expect(votes()).toEqual([])
        // The lock is not theirs to hold: the approval deadline still ends the run.
        await store.expireDueApprovals(new Date(requestTime.getTime() + 30 * 86_400_000), 10)
        expect(status(runId)).toMatchObject({ status: 'expired' })
        expect((await start()).status).toBe(201)
        expect(logs).toContainEqual(logged(runId))
        expect(JSON.stringify(logs)).not.toContain(imported)
    })

    it.each<[string, object, string]>([
        ['approve', {}, 'queued'],
        ['reject', { comment: 'No' }, 'rejected'],
        ['cancel', {}, 'cancelled']
    ])('leaves %s to someone else who may', async (verb, body, ended) => {
        const runId = await waiting()
        const imported = person('owner', { id: id() })
        expect(await send(imported, runId, verb, body)).toMatchObject({ code: 'run.unusable_id' })

        expect(await send(approver, runId, verb, body)).toMatchObject({ http: 200, run: { status: ended } })
    })
})

describe('starting a run', () => {
    it.each(unusable)('tells an id that %s that no try will help, and takes no lock', async (_, id) => {
        const imported = person('owner', { id: id() })
        const said: string[] = []
        const starter = appFor({
            runStart: { store, clock, ids, log: { error: (message) => said.push(message) } }
        })
        const asked = { releaseId, releaseRevision: 1, rev, actionId: 'ship', environmentId: 'staging' }

        for (let attempt = 0; attempt < 2; attempt++) {
            const headers = { 'idempotency-key': ids.next(), 'x-grant-confirm': 'yes' }
            const refused = await post(starter, imported, '', asked, headers)

            expect(refused.status).toBe(409)
            expect(await refused.json()).toMatchObject({
                code: 'run.unusable_id',
                detail: expect.stringContaining('someone else who may run this action can start the run')
            })
        }
        expect(rows('SELECT id FROM run')).toEqual([])
        expect(rows('SELECT id FROM job')).toEqual([])
        // Once for each try, and no id of a person.
        expect(said).toEqual(Array(2).fill('cannot start a run: an account id is not as Grant writes ids'))
        expect((await start()).status).toBe(201)
    })

    it.each(unusable)('does not count on an approver whose id %s', async (_, id) => {
        await publish({ action: { guards: { approvals: { required: 2 } } } })
        person('admin', { id: id() })

        expect(await answer(start())).toMatchObject({ http: 409, code: 'run.no_eligible_approver' })
        expect(rows('SELECT id FROM run')).toEqual([])

        person('admin')
        expect(await answer(start())).toMatchObject({ http: 201, run: { status: 'awaiting_approval' } })
    })
})

describe.each(unusable)('work on a running run by an id that %s', (_, id) => {
    it.each<[string, object]>([
        ['checklist', { itemId: 'login', checked: true }],
        ['finish', { status: 'failed' }]
    ])('refuses %s for good, and another person can still send it', async (verb, body) => {
        const runId = await queuedRun({
            executor: { kind: 'manual.checklist', config: { items: [{ id: 'login', text: 'Log in' }] } },
            result: { mode: 'manual' }
        })
        await deliver()
        expect(await run(runId)).toMatchObject({ status: 'running' })
        const imported = person('owner', { id: id() })
        const before = status(runId)
        const written = events(runId)

        const answered = await send(imported, runId, verb, body)

        expect(answered).toMatchObject({ http: 409, code: 'run.unusable_id', retryAfter: null })
        expect(answered.detail).toContain('the run also ends at its time limit')
        expect(answered.detail).not.toContain(imported)
        expect(status(runId)).toEqual(before)
        expect(events(runId)).toBe(written)
        expect(logs).toContainEqual(logged(runId))
        expect(await send(requester, runId, verb, body)).toMatchObject({ http: 200 })
    })
})

describe('a session id that is no UUID', () => {
    /** A member as usual, whose session is read under an id the store cannot hold. */
    const misnamed = () => {
        const user = person('owner')
        sessions.set(user, { id: 'not-a-session', at: requestTime })
        return user
    }

    it.each<[string, object]>([
        ['approve', {}],
        ['reject', { comment: 'No' }],
        ['cancel', {}]
    ])('keeps its answer to %s', async (verb, body) => {
        const runId = await waiting()
        const before = status(runId)

        expect(await send(misnamed(), runId, verb, body)).toMatchObject({ http: 503, code: 'run.busy' })
        expect(status(runId)).toEqual(before)
    })

    it('keeps its answer to starting a run', async () => {
        expect(await answer(start(misnamed()))).toMatchObject({ http: 409, code: 'auth.session_changed' })
        expect(rows('SELECT id FROM run')).toEqual([])
    })
})
