// SPDX-License-Identifier: Apache-2.0
// composeRuns: what each role of process gets, and runs that end well, from POST /runs to their result, over
// the API, the job runner and the scheduler wired from it.

import { createRunToken } from '@grantgate/auth'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { lookIsDue, publishFor, server, started, startRun, workflow } from './run-composition.fixtures.ts'
import {
    answer,
    approver,
    BASE,
    post,
    publish,
    requester,
    setUp,
    store,
    tearDown
} from './run-decision.fixtures.ts'
import {
    eventsOf,
    github,
    later,
    logs,
    received,
    run,
    sends,
    startProviders
} from './run-dispatch-job.fixtures.ts'

beforeEach(async () => {
    await setUp()
    await startProviders()
})
afterEach(tearDown)

const statuses = async (runId: string) =>
    (await store.listRunEvents(runId)).flatMap(({ type, toStatus }) =>
        type === 'status_changed' ? [toStatus] : []
    )

describe('what a process gets by its role', () => {
    it.each([
        ['all', ['run.dispatch', 'run.reconcile'], 1, true],
        ['web', [], 0, true],
        ['worker', ['run.dispatch', 'run.reconcile'], 1, false]
    ] as const)('%s', (role, handlers, tasks, answersCallbacks) => {
        const { composed } = server(role)

        expect(Object.keys(composed.handlers)).toEqual(handlers)
        expect(composed.tasks).toHaveLength(tasks)
        expect(composed.callbacks !== undefined).toBe(answersCallbacks)
    })
})

describe('a GitHub run', () => {
    it('goes from POST /runs to its workflow’s report, with the API and the jobs in processes apart', async () => {
        await publishFor('github', { result: { mode: 'callback' } })
        const [web, worker] = [server('web'), server('worker')]
        const runId = await started(web)

        expect(await web.work()).toBe(0)
        expect(sends('github')).toBe(0)
        expect(await worker.work()).toBe(1)
        expect(await run(runId)).toMatchObject({ status: 'running' })
        expect(sends('github')).toBe(1)
        // Its lock is held while the workflow works.
        expect(await startRun(web)).toMatchObject({ http: 409, code: 'run.lock_conflict' })

        expect(await workflow(web, ['finish', '--status', 'success'])).toEqual({
            code: 0,
            output: 'Grant recorded run #1 as succeeded.'
        })
        expect(await run(runId)).toMatchObject({ status: 'succeeded' })
        expect(await statuses(runId)).toEqual(['queued', 'running', 'succeeded'])
        expect(await startRun(web)).toMatchObject({ http: 201 })
    })

    it('waits for its approval before anything is sent', async () => {
        await publishFor('github', { result: { mode: 'callback' }, guards: { approvals: { required: 1 } } })
        const grant = server()
        const runId = await started(grant, 'awaiting_approval')

        expect(await grant.work()).toBe(0)
        expect(sends('github')).toBe(0)
        expect(await answer(post(grant.app, approver, `/${runId}/approve`, {}))).toMatchObject({ http: 200 })
        expect(await grant.work()).toBe(1)
        expect(sends('github')).toBe(1)
        expect(await workflow(grant, ['finish', '--status', 'failure'])).toMatchObject({ code: 0 })
        expect(await statuses(runId)).toEqual(['awaiting_approval', 'queued', 'running', 'failed'])
    })

    it('is followed by the provider’s status, which the scan asks for', async () => {
        await publishFor('github')
        const grant = server()
        const runId = await started(grant)

        await grant.work()
        github.updateRun(github.runs[0]?.id as number, { status: 'completed', conclusion: 'success' })
        // Not due yet: the scan queues nothing.
        expect(await grant.scan()).toBe(0)
        lookIsDue()
        expect(await grant.scan()).toBe(1)

        expect(await run(runId)).toMatchObject({
            status: 'succeeded',
            result: { providerStatus: 'completed/success' }
        })
        expect(await startRun(grant)).toMatchObject({ http: 201 })
    })

    it.each(['before', 'after'] as const)(
        'keeps the provider’s word over a report sent %s it, and says once that they differ',
        async (when) => {
            await publishFor('github')
            const grant = server()
            const runId = await started(grant)
            await grant.work()
            const report = async () =>
                expect(await workflow(grant, ['finish', '--status', 'success'])).toMatchObject({ code: 0 })

            if (when === 'before') await report()
            expect(await run(runId)).toMatchObject({ status: 'running' })
            github.updateRun(github.runs[0]?.id as number, { status: 'completed', conclusion: 'failure' })
            lookIsDue()
            await grant.scan()
            if (when === 'after') await report()
            await report()

            expect(await run(runId)).toMatchObject({ status: 'failed' })
            expect(logs.map(({ fields }) => fields).filter((fields) => 'reported' in fields)).toEqual([
                { code: 'CALLBACK_MISMATCH', runId, reported: 'succeeded', provider: 'failed' }
            ])
        }
    )
})

describe('a run a person finishes', () => {
    it('takes its workflow’s report as a note, and ends as the person says', async () => {
        await publishFor('github', { result: { mode: 'manual' } })
        const grant = server()
        const runId = await started(grant)

        await grant.work()
        const report = await workflow(grant, ['finish', '--status', 'success', '--note', 'deployed'])

        // Not the workflow step’s failure: it did what it could.
        expect(report.code).toBe(0)
        expect(report.output).toContain('Grant did not end the run')
        expect(report.output).toContain('A person finishes this run in Grant')
        expect(await run(runId)).toMatchObject({ status: 'running', result: null })
        expect(await eventsOf(runId)).toContainEqual([
            'callback_event',
            { status: 'succeeded', note: 'deployed' }
        ])

        expect(
            await answer(post(grant.app, requester, `/${runId}/finish`, { status: 'failed' }))
        ).toMatchObject({ http: 200 })
        expect(await statuses(runId)).toEqual(['queued', 'running', 'failed'])
    })
})

describe('a callback that may not have been recorded', () => {
    /** An id a caller made up, longer than any of Grant’s. */
    const finishWith = (at: ReturnType<typeof server>, runId: string, token: string) =>
        at.app.request(`${BASE}/api/v1/runs/${runId}/finish`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ status: 'succeeded' })
        })

    it('is logged when the store fails, with the run id cut to an id’s length', async () => {
        const grant = server()
        const runId = `${'0'.repeat(36)}${'x'.repeat(200)}`
        vi.spyOn(store, 'getRunDetail').mockRejectedValue(new Error('the store’s own words'))

        expect((await finishWith(grant, runId, createRunToken())).status).toBe(503)

        expect(logs).toEqual([
            {
                fields: {
                    kind: 'unread',
                    operation: 'authenticate',
                    runId: '0'.repeat(36),
                    recorded: false,
                    errorName: 'Error'
                },
                message: 'a run callback may not have been recorded as it was sent'
            }
        ])
    })

    it('is logged 60 times a minute where no token could be checked, which anyone can bring about', async () => {
        const grant = server()
        vi.spyOn(store, 'getRunDetail').mockRejectedValue(new Error('the store’s own words'))
        const unchecked = async (times: number) => {
            logs.length = 0
            for (let sent = 0; sent < times; sent++) {
                expect((await finishWith(grant, 'r', createRunToken())).status).toBe(503)
            }
        }

        await unchecked(70)

        expect(logs).toHaveLength(61)
        expect(logs.at(-1)).toEqual({
            fields: { kind: 'unread', operation: 'authenticate' },
            message: 'further run tokens that cannot be checked are not logged for a minute'
        })

        later(60_000)
        await unchecked(1)

        expect(logs).toHaveLength(1)
    })

    it('is logged when the store refuses what the token allows', async () => {
        await publishFor('http', { result: { mode: 'callback' } }, { includeGrantContext: true })
        const grant = server()
        const runId = await started(grant)
        await grant.work()
        const header = received[0]?.headers.get('x-grant-context') ?? ''
        const { token } = JSON.parse(Buffer.from(header, 'base64url').toString()) as { token: string }
        vi.spyOn(store, 'commitCallbackResult').mockResolvedValue(false)
        logs.length = 0

        expect((await finishWith(grant, runId, token)).status).toBe(401)

        expect(logs).toEqual([
            {
                fields: { kind: 'refused', operation: 'finish', runId },
                message: 'a run callback may not have been recorded as it was sent'
            }
        ])
    })
})

describe('an HTTP run', () => {
    it('is finished by its target, with the context the request carried', async () => {
        await publishFor('http', { result: { mode: 'callback' } }, { includeGrantContext: true })
        const grant = server()
        const runId = await started(grant)

        await grant.work()
        expect(await run(runId)).toMatchObject({ status: 'running' })
        const header = received[0]?.headers.get('x-grant-context') ?? ''
        const context = JSON.parse(Buffer.from(header, 'base64url').toString()) as Record<string, string>
        const report = await grant.app.request(`${context.callbackUrl}/finish`, {
            method: 'POST',
            headers: { authorization: `Bearer ${context.token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ status: 'succeeded' })
        })

        expect(report.status).toBe(200)
        expect(await run(runId)).toMatchObject({ status: 'succeeded' })
        expect(sends('http')).toBe(1)
    })

    it('is over once its target takes it, in the fire-and-forget mode', async () => {
        await publishFor('http', { result: { mode: 'fire_and_forget' } })
        const grant = server()
        const runId = await started(grant)

        await grant.work()

        expect(await run(runId)).toMatchObject({ status: 'succeeded' })
        expect(await startRun(grant)).toMatchObject({ http: 201 })
    })
})

describe('a checklist', () => {
    it('is started by the job, ticked and finished by people', async () => {
        const items = [
            { id: 'login', text: 'Log in as {{ release.tag }}' },
            { id: 'note', text: 'Write down the build number', required: false }
        ]
        await publish({
            action: {
                guards: {},
                rerun: 'always',
                executor: { kind: 'manual.checklist', config: { items } }
            }
        })
        const grant = server()
        const runId = await started(grant)

        await grant.work()
        expect(await run(runId)).toMatchObject({
            status: 'running',
            executorState: { renderedText: { items: { login: 'Log in as v1.2.0' } } }
        })
        const person = (path: string, body: object) =>
            answer(post(grant.app, requester, `/${runId}${path}`, body))
        // The required item is not ticked yet.
        expect(await person('/finish', { status: 'succeeded' })).toMatchObject({ http: 409 })
        expect(await person('/checklist', { itemId: 'login', checked: true })).toMatchObject({ http: 200 })
        expect(await person('/finish', { status: 'succeeded' })).toMatchObject({ http: 200 })

        expect(await run(runId)).toMatchObject({ status: 'succeeded' })
        expect(await startRun(grant)).toMatchObject({ http: 201 })
    })
})
