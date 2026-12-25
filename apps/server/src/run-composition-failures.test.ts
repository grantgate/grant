// SPDX-License-Identifier: Apache-2.0
// The ends that are not well, over the server's composition: two presses at once, a refused send, an answer
// that was lost, a run past its limit and a process that stops mid-send. Nothing may be sent twice, and no
// lock may be kept by a run that is over.

import { LOCK_SECONDS } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    limitHasPassed,
    lookIsDue,
    publishFor,
    server,
    started,
    startRun,
    workflow
} from './run-composition.fixtures.ts'
import { publish, setUp, store, tearDown } from './run-decision.fixtures.ts'
import { beforeGitHub, github, later, run, sends, startProviders } from './run-dispatch-job.fixtures.ts'

beforeEach(async () => {
    await setUp()
    await startProviders()
})
afterEach(tearDown)

const jobs = async () => (await store.listJobs()).map(({ type, status }) => `${type} ${status}`).sort()

describe('two requests for one action at once', () => {
    it('makes one run of one of them, refuses the other, and sends once', async () => {
        await publishFor('github')
        const grant = server()

        const answers = await Promise.all([startRun(grant), startRun(grant)])

        expect(answers.map(({ http }) => http).sort()).toEqual([201, 409])
        expect(answers.find(({ http }) => http === 409)?.code).toBe('run.lock_conflict')
        expect(await jobs()).toEqual(['run.dispatch pending'])
        await grant.work()
        expect(sends('github')).toBe(1)
    })
})

describe('a send the provider refuses', () => {
    it('ends the run and gives its lock back, so that the next one can start', async () => {
        await publishFor('github')
        const grant = server()
        const refused = await started(grant)

        beforeGitHub.act = () => Response.json({ message: 'Not Found' }, { status: 404 })
        await grant.work()

        expect(await run(refused)).toMatchObject({
            status: 'dispatch_failed',
            result: { error: { code: 'not_found', providerStatus: 404 } }
        })
        beforeGitHub.act = () => {}
        const next = await started(grant)
        await grant.work()
        expect(await run(next)).toMatchObject({ status: 'running' })
        expect([sends('github'), github.runs.length]).toEqual([2, 1])
    })
})

describe('a send whose answer was lost', () => {
    it('is found by the scan and followed, and is never sent again', async () => {
        await publishFor('github')
        const grant = server()
        const runId = await started(grant)

        github.failNext('dispatch', { status: 502, afterAccept: true })
        await grant.work()

        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })
        expect(await startRun(grant)).toMatchObject({ http: 409 })
        lookIsDue()
        expect(await grant.scan()).toBe(1)
        expect(await run(runId)).toMatchObject({
            status: 'running',
            dispatchUncertain: false,
            externalRef: { id: String(github.runs[0]?.id) }
        })
        expect([sends('github'), github.runs.length]).toEqual([1, 1])
    })
})

describe('a run past its time limit', () => {
    it('is ended by the scan, lets go of its lock, and still takes the workflow’s late report', async () => {
        await publishFor('github', { result: { mode: 'callback' } })
        const grant = server()
        const runId = await started(grant)
        await grant.work()

        limitHasPassed()
        expect(await grant.scan()).toBe(1)

        expect(await run(runId)).toMatchObject({
            status: 'timed_out',
            result: { error: { code: 'run_timed_out' } }
        })
        expect(await startRun(grant)).toMatchObject({ http: 201 })
        expect(await workflow(grant, ['finish', '--status', 'success'])).toMatchObject({ code: 0 })
        expect(await run(runId)).toMatchObject({ status: 'succeeded' })
    })

    it('ends a checklist nobody finished', async () => {
        await publish({
            action: {
                guards: {},
                rerun: 'always',
                executor: { kind: 'manual.checklist', config: { items: [{ id: 'a', text: 'Check it' }] } }
            }
        })
        const grant = server()
        const runId = await started(grant)
        await grant.work()

        limitHasPassed()
        await grant.scan()

        expect(await run(runId)).toMatchObject({ status: 'timed_out' })
        expect(await startRun(grant)).toMatchObject({ http: 201 })
    })
})

describe('a process that stops between the claim and the answer', () => {
    it('leaves a run that its successor finds, without sending it again', async () => {
        await publishFor('github')
        const stopped = server()
        const runId = await started(stopped)
        let answerNow = () => {}
        const answered = new Promise<void>((resolve) => {
            answerNow = resolve
        })
        let reached = () => {}
        const sent = new Promise<void>((resolve) => {
            reached = resolve
        })

        // GitHub takes the dispatch and starts the workflow; its answer does not come back to this process.
        beforeGitHub.act = async (request) => {
            const response = await github.fetch(request.clone())
            reached()
            await answered
            return response
        }
        expect(await stopped.runner.poll()).toBe(1)
        await sent
        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })

        const successor = server()
        // While the claim on the job holds, nobody takes it.
        expect(await successor.work()).toBe(0)
        later(LOCK_SECONDS * 1000 + 1)
        beforeGitHub.act = () => {}
        expect(await successor.work()).toBe(1)

        expect(sends('github')).toBe(1)
        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })
        lookIsDue()
        await successor.scan()
        expect(await run(runId)).toMatchObject({
            status: 'running',
            externalRef: { id: String(github.runs[0]?.id) }
        })
        const found = await run(runId)
        const events = await store.listRunEvents(runId)

        // The old process was only stuck: what it hears now changes nothing.
        answerNow()
        await stopped.runner.idle()
        // Not only the status and the run at GitHub, which its late answer would give the same.
        expect(await run(runId)).toEqual(found)
        expect(await store.listRunEvents(runId)).toEqual(events)
        expect(events.filter(({ toStatus }) => toStatus === 'running')).toHaveLength(1)
        expect([sends('github'), github.runs.length]).toEqual([1, 1])
    })
})
