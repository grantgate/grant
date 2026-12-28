// SPDX-License-Identifier: Apache-2.0
// What people do to runs, as the audit log records it: started, sent past a warning, approved, rejected,
// cancelled and finished by hand; a repeated press records once.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type AuditEvent, createAuditRecorder } from './audit-record.ts'
import {
    answer,
    appFor,
    approver,
    clock,
    ids,
    orgId,
    post,
    publish,
    releaseId,
    requester,
    rev,
    setUp,
    store,
    tearDown,
    waiting
} from './run-decision.fixtures.ts'
import { deliver, queuedRun, startProviders } from './run-dispatch-job.fixtures.ts'

const ADDRESS = '203.0.113.7'
const AGENT = 'AuditRunsTest/1.0'
const items = [{ id: 'login', text: 'Log in' }]

const warningRule = {
    id: 'gate',
    name: 'Gate',
    when: 'true',
    // biome-ignore lint/suspicious/noThenProperty: Canonical config field; a rule is not a promise.
    then: { warn: ['ship'] },
    reason: 'Release rule'
}

let app: ReturnType<typeof appFor>
let recorded: Promise<void>[]
let errors: object[]

/** The app with the routes' store replaced by one method of a test, as a lost answer is made. */
function build(overrides: Partial<typeof store> = {}) {
    recorded = []
    errors = []
    const working = { ...store, ...overrides }
    const recorder = createAuditRecorder({
        audit: working,
        clock,
        ids,
        log: { error: (fields) => errors.push(fields) }
    })
    const tell = (event: AuditEvent) => void recorded.push(recorder.record(event))
    return appFor({
        clientIp: () => ADDRESS,
        runStart: { store: working, clock, ids, onEvent: tell },
        runDecisions: { store: working, clock, ids, onEvent: tell },
        runWork: { store: working, clock, onEvent: tell }
    })
}

beforeEach(async () => {
    await setUp()
    app = build()
})
afterEach(tearDown)

/** The events written for the recorded calls so far, newest first. */
async function rows() {
    await Promise.all(recorded)
    recorded = []
    return store.listAuditEvents({ orgId, limit: 100 })
}

/** A manual run past dispatch, with its one item ticked: the app under test can finish it. */
async function runningRun() {
    await startProviders()
    const runId = await queuedRun({
        executor: { kind: 'manual.checklist', config: { items } },
        lock: { scope: 'release' },
        result: { mode: 'manual', timeout: '45m' }
    })
    await deliver()
    expect((await store.getRunDetail(runId))?.status).toBe('running')
    expect(
        (await post(app, requester, `/${runId}/checklist`, { itemId: 'login', checked: true })).status
    ).toBe(200)
    return runId
}

const start = (key: string, body: object = {}, confirm = 'yes') =>
    post(
        app,
        requester,
        '',
        {
            releaseId,
            releaseRevision: 1,
            rev,
            actionId: 'ship',
            environmentId: 'staging',
            ...body
        },
        {
            'idempotency-key': key,
            'x-grant-confirm': confirm,
            'user-agent': AGENT
        }
    )

describe('run actions in the audit log', () => {
    it('records a run started once, with its action, place, number, tag and reason', async () => {
        const key = ids.next()
        const body = { reason: 'Ship the fix.' }
        expect((await answer(start(key, body))).http).toBe(201)
        const [row] = await rows()
        expect(row).toMatchObject({
            action: 'run.started',
            actorType: 'user',
            actorId: requester,
            ip: ADDRESS,
            userAgent: AGENT,
            subjectType: 'run',
            payload: {
                actionId: 'ship',
                environmentId: 'staging',
                number: 1,
                releaseTag: 'v1.2.0',
                reason: 'Ship the fix.'
            }
        })
        // The same press again: answered with the same run, and recorded once.
        expect((await answer(start(key, body))).http).toBeLessThan(300)
        expect(await rows()).toHaveLength(1)
    })

    it('records a run sent past a warning', async () => {
        await publish({ rules: [warningRule] })
        expect((await answer(start(ids.next(), { reason: 'This is intentional.' }, 'Staging'))).http).toBe(
            201
        )
        const written = await rows()
        expect(written.map((row) => row.action).sort()).toEqual(['run.started', 'run.warning_acknowledged'])
        expect(written.find((row) => row.action === 'run.warning_acknowledged')?.payload).toMatchObject({
            rules: ['gate'],
            actionId: 'ship'
        })
    })

    it('records an approval once, though the press is repeated', async () => {
        const runId = await waiting()
        expect((await answer(post(app, approver, `/${runId}/approve`, {}))).http).toBe(200)
        expect((await answer(post(app, approver, `/${runId}/approve`, {}))).http).toBe(200)
        const written = await rows()
        expect(written.map((row) => row.action)).toEqual(['run.approved'])
        expect(written[0]).toMatchObject({
            action: 'run.approved',
            actorType: 'user',
            actorId: approver,
            subjectType: 'run',
            subjectId: runId,
            payload: { actionId: 'ship', environmentId: 'staging', number: 1, releaseTag: 'v1.2.0' }
        })
    })

    it('records a rejection once, with its reason', async () => {
        const runId = await waiting()
        const reject = () => post(app, approver, `/${runId}/reject`, { comment: 'No.' })
        expect((await answer(reject())).http).toBe(200)
        expect((await answer(reject())).http).toBe(200)
        const written = await rows()
        expect(written.map((row) => row.action)).toEqual(['run.rejected'])
        expect(written[0]?.payload).toMatchObject({ reason: 'No.', number: 1 })
    })

    it('records a cancellation once, though the press is repeated', async () => {
        const runId = await waiting()
        const cancel = () => post(app, requester, `/${runId}/cancel`, {})
        expect((await answer(cancel())).http).toBe(200)
        expect((await answer(cancel())).http).toBe(200)
        const written = await rows()
        expect(written.map((row) => row.action)).toEqual(['run.cancelled'])
        expect(written[0]).toMatchObject({ actorId: requester, subjectId: runId })
    })

    it('records a start whose create landed and then threw, once after a retry', async () => {
        let lost = true
        app = build({
            createRun: async (...args) => {
                const created = await store.createRun(...args)
                if (lost) {
                    lost = false
                    throw new Error('the answer was lost')
                }
                return created
            }
        })
        const key = ids.next()
        const body = { reason: 'Ship the fix.' }
        expect((await answer(start(key, body))).http).toBe(503)
        expect(await rows()).toEqual([])

        const retried = await answer(start(key, body))
        expect(retried.http).toBe(200)
        expect((await answer(start(key, body))).http).toBe(200)
        const written = await rows()
        expect(written.map((row) => row.action)).toEqual(['run.started'])
        const runId = retried.run?.id as string
        const run = await store.getRunDetail(runId)
        expect(written[0]).toMatchObject({
            subjectId: runId,
            occurredAt: run?.createdAt,
            actorId: requester,
            payload: { actionId: 'ship', number: 1, releaseTag: 'v1.2.0', reason: 'Ship the fix.' }
        })
    })

    it('records an approval whose commit landed and then threw, once, at the stored time', async () => {
        let lost = true
        app = build({
            commitRunApproval: async (scope, input) => {
                const written = await store.commitRunApproval(scope, input)
                if (lost) {
                    lost = false
                    throw new Error('the answer was lost')
                }
                return written
            },
            completeRunApproval: async (scope, input) => {
                const completion = await store.completeRunApproval(scope, input)
                if (lost && completion === 'recorded') {
                    lost = false
                    throw new Error('the answer was lost')
                }
                return completion
            }
        })
        const runId = await waiting()
        const approve = () => post(app, approver, `/${runId}/approve`, {})

        expect((await answer(approve())).http).toBe(200)
        expect((await answer(approve())).http).toBe(200)
        expect((await answer(approve())).http).toBe(200)
        const written = await rows()
        expect(written.map((row) => row.action)).toEqual(['run.approved'])
        const [decision] = await store.listRunDecisions({ orgId }, runId)
        expect(written[0]).toMatchObject({
            subjectId: runId,
            actorId: approver,
            occurredAt: decision?.createdAt,
            payload: { actionId: 'ship', number: 1, releaseTag: 'v1.2.0' }
        })
    })

    it('records a finish whose commit landed and then threw, once after a retry', async () => {
        let lost = true
        app = build({
            commitRunFinish: async (scope, input) => {
                const written = await store.commitRunFinish(scope, input)
                if (lost) {
                    lost = false
                    throw new Error('the answer was lost')
                }
                return written
            }
        })
        const runId = await runningRun()
        const finish = (note: string) =>
            post(app, requester, `/${runId}/finish`, { status: 'succeeded', note })

        expect((await finish('Done.')).status).toBe(503)
        expect(await rows()).toEqual([])
        // The note of the retry was never stored, so it is not what the log says.
        expect((await finish('Another note.')).status).toBe(200)
        expect((await finish('Another note.')).status).toBe(200)
        const written = await rows()
        expect(written.map((row) => row.action)).toEqual(['run.finished'])
        const change = await store.readStatusChange({ orgId }, runId, 'succeeded')
        expect(written[0]).toMatchObject({
            subjectId: runId,
            actorId: requester,
            occurredAt: change?.createdAt,
            payload: { number: 1, releaseTag: 'v1.2.0', reason: 'Done.', actionId: 'ship' }
        })
    })

    it('records a run finished by hand once', async () => {
        const runId = await runningRun()
        const finish = () => post(app, requester, `/${runId}/finish`, { status: 'succeeded', note: 'Done.' })
        expect((await finish()).status).toBe(200)
        const [row] = await rows()
        expect(row).toMatchObject({
            action: 'run.finished',
            actorType: 'user',
            actorId: requester,
            subjectType: 'run',
            subjectId: runId,
            payload: { number: 1, releaseTag: 'v1.2.0', reason: 'Done.', actionId: 'ship' }
        })
        // It already ended as asked: nothing more is recorded.
        expect((await finish()).status).toBe(200)
        expect(await rows()).toHaveLength(1)
    })
})
