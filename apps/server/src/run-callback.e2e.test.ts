// SPDX-License-Identifier: Apache-2.0
// End to end, in one process: core dispatches a queued run through the GitHub connector to a fake GitHub,
// the "workflow" then runs `grant run finish` with the grant_context it received, the CLI calls this
// server, and the run ends succeeded. Every piece is the real one except GitHub and the network.

import { createRunTokens } from '@grantgate/auth'
import { runCli } from '@grantgate/cli'
import { github } from '@grantgate/connector-github'
import type { DispatchRequest, Executor } from '@grantgate/connector-sdk'
import {
    createTestContext,
    type FakeGitHub,
    fakeGitHub,
    type TestContext
} from '@grantgate/connector-sdk/testing'
import {
    CORRELATION_WINDOW_MS,
    DEFAULT_RUN_TIMEOUT_MS,
    type DispatchTarget,
    dispatchRun,
    reconcileUncertainDispatch,
    TOKEN_GRACE_MS
} from '@grantgate/core'
import { openSqlite, type Store } from '@grantgate/db'
import type { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from './app.ts'

const BASE_URL = 'https://grant.example.com'
const ORG = '0193d1f2-0000-7000-8000-0000000000aa'

let fake: FakeGitHub
let ctx: TestContext
let store: Store
let app: Hono
let executor: Executor
let sequence = 0

const nextId = () => `0193d1f2-7a00-7000-8000-${(++sequence).toString(16).padStart(12, '0')}`
const ports = () => ({ runs: store, tokens: createRunTokens(), clock: ctx.clock })

async function setup(options: { returnRunDetails?: boolean } = {}) {
    ctx = createTestContext({ now: new Date('2026-12-07T08:00:00Z') })
    const clock = ctx.clock

    fake = await fakeGitHub({
        now: () => clock.now(),
        ...options,
        repos: {
            'acme/app': {
                installationId: 41,
                workflows: {
                    'deploy.yml': {
                        inputs: ['release_tag', 'grant_context'],
                        // What the snippet's run-name evaluates to on GitHub.
                        runName: (inputs) =>
                            `deploy.yml · grant:${(JSON.parse(inputs.grant_context ?? '{}') as { runId: string }).runId}`
                    },
                    // A workflow whose author left out the run-name marker.
                    'plain.yml': {}
                }
            }
        }
    })
    ctx = createTestContext({
        now: clock.now(),
        fakes: [fake],
        baseUrl: BASE_URL,
        connection: { kind: 'github', config: { apiUrl: fake.url, clientId: fake.clientId } },
        secrets: { PRIVATE_KEY: fake.privateKeyPkcs1Pem }
    })
    executor = github.create(ctx).executors?.['github.workflow_dispatch'] as Executor
    store?.close()
    store = openSqlite(':memory:')
    app = createApp({ version: 'test', baseUrl: BASE_URL, runs: ports() })
}

async function queuedRun(): Promise<string> {
    const id = nextId()
    const created = await store.createRun({
        id,
        orgId: ORG,
        projectId: '0193d1f2-0000-7000-8000-0000000000bb',
        actionId: 'deploy',
        releaseId: nextId(),
        environmentId: 'production',
        lockKey: null,
        envKey: null,
        envExclusive: false,
        status: 'queued',
        actorId: 'alice',
        source: 'web',
        now: ctx.clock.now()
    })

    expect(created.created).toBe(true)
    return id
}

/** What the composition root builds from the published action and the run. */
function targetFor(runId: string, workflow = 'deploy.yml'): DispatchTarget {
    const request = (token: string): DispatchRequest => ({
        run: {
            id: runId,
            number: 1,
            url: `${BASE_URL}/runs/${runId}`,
            actor: { id: 'alice', label: 'alice@example.com' },
            source: 'web'
        },
        release: { tag: 'v1.4.2' },
        action: { id: 'deploy', label: 'Deploy' },
        config: { repo: 'acme/app', workflow, ref: 'main' },
        mapping: { kind: 'inputs', values: { release_tag: 'v1.4.2' } },
        grantContext: {
            v: 1,
            runId,
            runUrl: `${BASE_URL}/runs/${runId}`,
            callbackUrl: `${BASE_URL}/api/v1/runs/${runId}`,
            token
        },
        idempotencyKey: runId
    })

    return {
        dispatch: (token) => executor.dispatch(request(token)),
        correlate: (since) => executor.correlate?.(request(''), since) ?? Promise.resolve(undefined)
    }
}

/** The workflow's report step: `grant run finish`, with GRANT_CONTEXT from its grant_context input. */
async function workflowReports(runIndex: number, args: string[]) {
    const lines: string[] = []
    const code = await runCli(
        ['run', ...args],
        { GRANT_CONTEXT: fake.runs[runIndex]?.inputs.grant_context },
        {
            out: (line) => lines.push(line),
            err: (line) => lines.push(line),
            // The CLI's HTTP goes straight into the app instead of the network.
            fetch: async (url, init) => {
                expect(url.startsWith(`${BASE_URL}/api/v1/runs/`)).toBe(true)
                return app.request(url, init)
            }
        },
        '0.0.0'
    )

    return { code, output: lines.join('\n') }
}

beforeEach(() => setup())
afterEach(() => store.close())

describe('workflow_dispatch with a callback, end to end', () => {
    it('dispatches, lets the workflow report success, and records it', async () => {
        const runId = await queuedRun()

        expect(await dispatchRun(ports(), { runId, target: targetFor(runId), attempt: 1 })).toEqual({
            kind: 'running'
        })

        const [githubRun] = fake.runs
        const running = await store.getRunDetail(runId)

        expect(running).toMatchObject({
            status: 'running',
            externalRef: { id: String(githubRun?.id), url: githubRun?.htmlUrl, data: { repo: 'acme/app' } },
            timeoutAt: new Date(ctx.clock.now().getTime() + DEFAULT_RUN_TIMEOUT_MS)
        })
        // GitHub received the token; Grant kept only its hash.
        const token = JSON.parse(githubRun?.inputs.grant_context ?? '{}').token as string

        expect(token).toMatch(/^grant_run_/)
        expect(running?.callbackTokenHash).toMatch(/^[0-9a-f]{64}$/)
        expect(JSON.stringify(await store.listRunEvents(runId))).not.toContain(token)

        ctx.clock.advance(90_000)
        expect(await workflowReports(0, ['event', '--note', 'Migrations done'])).toEqual({
            code: 0,
            output: 'Grant added the event to run #1.'
        })
        expect(
            await workflowReports(0, [
                'finish',
                '--status',
                'success',
                '--link',
                'Logs=https://github.test/logs'
            ])
        ).toEqual({ code: 0, output: 'Grant recorded run #1 as succeeded.' })

        expect(await store.getRunDetail(runId)).toMatchObject({
            status: 'succeeded',
            finishedAt: ctx.clock.now(),
            nextReconcileAt: null,
            result: { conclusion: 'succeeded', links: [{ label: 'Logs', url: 'https://github.test/logs' }] }
        })
        expect(
            (await store.listRunEvents(runId)).map((event) => [event.type, event.toStatus, event.actor])
        ).toEqual([
            ['dispatch_attempt', null, 'system'],
            ['status_changed', 'running', 'system'],
            ['callback_event', null, 'run_token'],
            ['status_changed', 'succeeded', 'run_token']
        ])
    })

    it('keeps the first result: a second finish changes nothing and does not fail the step', async () => {
        const runId = await queuedRun()

        await dispatchRun(ports(), { runId, target: targetFor(runId), attempt: 1 })
        await workflowReports(0, ['finish', '--status', 'failure'])

        const again = await workflowReports(0, ['finish', '--status', 'success'])

        expect(again.code).toBe(0)
        expect(again.output).toContain('Grant kept the earlier result: Run #1 is failed.')
        expect((await store.getRunDetail(runId))?.status).toBe('failed')
    })

    it('finds the run of an uncertain dispatch by its marker, then takes the callback', async () => {
        const runId = await queuedRun()

        fake.failNext('dispatch', { status: 502, afterAccept: true })
        expect(await dispatchRun(ports(), { runId, target: targetFor(runId), attempt: 1 })).toEqual({
            kind: 'uncertain'
        })
        // A retry of the dispatch job must not start a second workflow run.
        expect(await dispatchRun(ports(), { runId, target: targetFor(runId), attempt: 2 })).toMatchObject({
            kind: 'skipped'
        })
        expect(fake.runs).toHaveLength(1)

        ctx.clock.advance(15_000)
        expect(await reconcileUncertainDispatch(ports(), { runId, target: targetFor(runId) })).toEqual({
            kind: 'running'
        })
        expect((await store.getRunDetail(runId))?.externalRef?.id).toBe(String(fake.runs[0]?.id))

        expect((await workflowReports(0, ['finish', '--status', 'cancelled'])).code).toBe(0)
        expect((await store.getRunDetail(runId))?.status).toBe('cancelled')
    })

    it('correlates on a GitHub without run details, and fails the run when nothing turns up', async () => {
        await setup({ returnRunDetails: false })
        const found = await queuedRun()

        expect(await dispatchRun(ports(), { runId: found, target: targetFor(found), attempt: 1 })).toEqual({
            kind: 'uncertain'
        })
        expect(await reconcileUncertainDispatch(ports(), { runId: found, target: targetFor(found) })).toEqual(
            {
                kind: 'running'
            }
        )

        // The workflow never started: the 5xx came before GitHub created anything.
        const lost = await queuedRun()

        fake.failNext('dispatch', { status: 503 })
        await dispatchRun(ports(), { runId: lost, target: targetFor(lost), attempt: 1 })
        ctx.clock.advance(CORRELATION_WINDOW_MS)
        expect(await reconcileUncertainDispatch(ports(), { runId: lost, target: targetFor(lost) })).toEqual({
            kind: 'dispatch_failed'
        })
        expect((await store.getRunDetail(lost))?.result?.error?.code).toBe('correlation_timeout')
    })

    it('retries with a new installation token after GitHub refuses the cached one', async () => {
        const first = await queuedRun()

        await dispatchRun(ports(), { runId: first, target: targetFor(first), attempt: 1 })
        await workflowReports(0, ['finish', '--status', 'success'])

        const second = await queuedRun()

        fake.failNext('dispatch', { status: 401, body: { message: 'Bad credentials' } })
        expect(await dispatchRun(ports(), { runId: second, target: targetFor(second), attempt: 1 })).toEqual({
            kind: 'retry',
            afterMs: 16_000,
            until: new Date(ctx.clock.now().getTime() + 16_000)
        })
        const until = new Date(ctx.clock.now().getTime() + 16_000)
        expect(await dispatchRun(ports(), { runId: second, target: targetFor(second), attempt: 2 })).toEqual({
            kind: 'waiting',
            until
        })
        ctx.clock.advance(16_000)
        expect(await dispatchRun(ports(), { runId: second, target: targetFor(second), attempt: 2 })).toEqual({
            kind: 'running'
        })
        expect(fake.counts.token).toBe(2)
        expect(fake.runs).toHaveLength(2)
    })

    it('takes the real result of a run Grant gave up looking for', async () => {
        await setup({ returnRunDetails: false })
        const runId = await queuedRun()

        await dispatchRun(ports(), { runId, target: targetFor(runId, 'plain.yml'), attempt: 1 })
        ctx.clock.advance(CORRELATION_WINDOW_MS)
        expect(
            await reconcileUncertainDispatch(ports(), { runId, target: targetFor(runId, 'plain.yml') })
        ).toEqual({
            kind: 'dispatch_failed'
        })

        // The workflow did start, and reports in the end.
        expect(await workflowReports(0, ['finish', '--status', 'success'])).toMatchObject({ code: 0 })
        expect(await store.getRunDetail(runId)).toMatchObject({
            status: 'succeeded',
            dispatchUncertain: false,
            result: { conclusion: 'succeeded' }
        })
        expect((await store.listRunEvents(runId)).at(-1)).toMatchObject({
            type: 'late_update',
            fromStatus: 'dispatch_failed'
        })
    })

    it('stops accepting the token when it expires', async () => {
        const runId = await queuedRun()

        await dispatchRun(ports(), { runId, target: targetFor(runId), attempt: 1 })
        ctx.clock.advance(DEFAULT_RUN_TIMEOUT_MS + TOKEN_GRACE_MS)

        const late = await workflowReports(0, ['finish', '--status', 'success'])

        expect(late.code).toBe(1)
        expect(late.output).toContain('The run token is missing, wrong or expired.')
        expect((await store.getRunDetail(runId))?.status).toBe('running')
    })

    it("refuses one run's token for another run", async () => {
        const first = await queuedRun()
        const second = await queuedRun()

        await dispatchRun(ports(), { runId: first, target: targetFor(first), attempt: 1 })
        await dispatchRun(ports(), { runId: second, target: targetFor(second), attempt: 1 })

        const context = JSON.parse(fake.runs[0]?.inputs.grant_context ?? '{}') as { token: string }
        const response = await app.request(`/api/v1/runs/${second}/finish`, {
            method: 'POST',
            headers: { authorization: `Bearer ${context.token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ status: 'succeeded' })
        })

        expect(response.status).toBe(401)
        expect((await store.getRunDetail(second))?.status).toBe('running')
    })
})
