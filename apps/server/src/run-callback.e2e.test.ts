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
    type CallbackResultIssue,
    CORRELATION_WINDOW_MS,
    DEFAULT_RUN_TIMEOUT_MS,
    type DispatchTarget,
    dispatchRun,
    type IdGenerator,
    reconcileUncertainDispatch,
    runLocks,
    type StoreClock,
    TOKEN_GRACE_MS
} from '@grantgate/core'
import { type NewRun, openSqlite, type Store } from '@grantgate/db'
import type { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'
import { readResultMode } from './run-dispatch-snapshot.ts'

const BASE_URL = 'https://grant.example.com'
const ORG = '0193d1f2-0000-7000-8000-0000000000aa'
const PROJECT = '0193d1f2-0000-7000-8000-0000000000bb'

let fake: FakeGitHub
let ctx: TestContext
let store: ReturnType<typeof openSqlite>
let app: Hono
let executor: Executor
let setBeforeProviderDispatch: (gate: (() => Promise<void>) | undefined) => void
let sequence = 0

const ids: IdGenerator = {
    next: () => `0193d1f2-7a00-7000-8000-${(++sequence).toString(16).padStart(12, '0')}`
}
// No scenario here should leave anything for an operator: checked after each test.
const issues: CallbackResultIssue[] = []
/** The test clock stands in for the database's, unless a scenario skews the app server's clock from it. */
let databaseClock: StoreClock
const ports = () => ({
    runs: store,
    results: store,
    resultMode: ({ orgId, id }: { orgId: string; id: string }) => readResultMode(store, { orgId }, id),
    tokens: createRunTokens(),
    clock: databaseClock,
    onResultIssue: (issue: CallbackResultIssue) => {
        issues.push(issue)
    }
})

// biome-ignore lint/suspicious/noExplicitAny: Store exposes the dialect-specific auth database as unknown.
const database = () => (store.authDatabase.db as any).$client
const databaseNow = () =>
    new Date(Date.parse(database().prepare("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS at").get().at))

async function setup({ appSkewMs, ...options }: { returnRunDetails?: boolean; appSkewMs?: number } = {}) {
    let beforeProviderDispatch: (() => Promise<void>) | undefined
    setBeforeProviderDispatch = (gate) => {
        beforeProviderDispatch = gate
    }
    store?.close()
    store = openSqlite(':memory:')
    // The guarded result writer measures the token deadline on the database clock, so start the app there.
    const now = databaseNow()
    const stamp = now.toISOString()

    // That writer checks that the run's project and release still belong to the run's organization.
    database()
        .prepare(
            'INSERT INTO project (id, org_id, slug, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .run(PROJECT, ORG, 'app', 'App', stamp, stamp)
    ctx = createTestContext({ now: new Date(now.getTime() + (appSkewMs ?? 0)) })
    const clock = ctx.clock
    databaseClock =
        appSkewMs === undefined ? { now: async () => clock.now() } : { now: () => store.databaseTime() }

    const provider = await fakeGitHub({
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
    fake = provider
    ctx = createTestContext({
        clock,
        fakes: [
            {
                url: provider.url,
                async fetch(request) {
                    if (request.method === 'POST' && new URL(request.url).pathname.endsWith('/dispatches'))
                        await beforeProviderDispatch?.()
                    return provider.fetch(request)
                }
            }
        ],
        baseUrl: BASE_URL,
        connection: { kind: 'github', config: { apiUrl: fake.url, clientId: fake.clientId } },
        secrets: { PRIVATE_KEY: fake.privateKeyPkcs1Pem }
    })
    executor = github.create(ctx).executors?.['github.workflow_dispatch'] as Executor
    app = createApp({ version: 'test', baseUrl: BASE_URL, runs: ports() })
}

let releases = 0

function queuedRequest(): NewRun {
    const releaseId = ids.next()
    const stamp = ctx.clock.now().toISOString()

    database()
        .prepare(`INSERT INTO release (id, org_id, project_id, release_type_id, tag, version, version_sort,
                status, source, config_revision_id, announced_by, created_at, updated_at)
            VALUES (?, ?, ?, 'web', ?, '{}', 'v1', 'ready', 'api', ?, 'alice', ?, ?)`)
        // A project holds one release of a type per tag.
        .run(releaseId, ORG, PROJECT, `v${++releases}`, ids.next(), stamp, stamp)

    return {
        id: ids.next(),
        orgId: ORG,
        projectId: PROJECT,
        actionId: 'deploy',
        releaseId,
        environmentId: 'production',
        lockKey: null,
        envKey: null,
        envExclusive: false,
        status: 'queued',
        actorId: 'alice',
        source: 'web',
        now: ctx.clock.now()
    }
}

async function queuedRun(): Promise<string> {
    const run = queuedRequest()
    expect(await store.createRun(run)).toMatchObject({ created: true })
    return run.id
}

/** What the composition root builds from the published action and the run. */
function targetFor(runId: string, workflow = 'deploy.yml', number = 1): DispatchTarget {
    const request = (token: string): DispatchRequest => ({
        run: {
            id: runId,
            number,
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
afterEach(() => {
    store?.close()
    expect(issues.splice(0)).toEqual([])
})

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

        const finished = await store.getRunDetail(runId)

        expect(finished).toMatchObject({
            status: 'succeeded',
            nextReconcileAt: null,
            result: { conclusion: 'succeeded', links: [{ label: 'Logs', url: 'https://github.test/logs' }] }
        })
        // The database clock stamps the finish; the app clock had moved 90 seconds on by then.
        expect(finished?.finishedAt?.getTime()).toBeGreaterThanOrEqual(ctx.clock.now().getTime() - 90_000)
        expect(finished?.finishedAt?.getTime()).toBeLessThanOrEqual(Date.now())
        expect(
            (await store.listRunEvents(runId)).map((event) => [event.type, event.toStatus, event.actor])
        ).toEqual([
            ['dispatch_attempt', null, 'system'],
            ['status_changed', 'running', 'system'],
            ['callback_event', null, 'run_token'],
            ['status_changed', 'succeeded', 'run_token']
        ])
    })

    it.each([
        ['ahead of', 6 * 3600_000],
        ['behind', -6 * 3600_000]
    ])(
        'takes a report when the app server’s clock is 6 hours %s the database’s',
        async (_case, appSkewMs) => {
            await setup({ appSkewMs })
            const runId = await queuedRun()
            const before = databaseNow().getTime()

            expect(await dispatchRun(ports(), { runId, target: targetFor(runId), attempt: 1 })).toEqual({
                kind: 'running'
            })
            const running = await store.getRunDetail(runId)
            // The database's time when dispatch claimed the run.
            const claimed = (running?.timeoutAt?.getTime() ?? 0) - DEFAULT_RUN_TIMEOUT_MS

            expect(claimed).toBeGreaterThanOrEqual(before)
            expect(claimed).toBeLessThanOrEqual(databaseNow().getTime())
            expect(running?.callbackTokenExpiresAt?.getTime()).toBe(
                claimed + DEFAULT_RUN_TIMEOUT_MS + TOKEN_GRACE_MS
            )
            expect(await workflowReports(0, ['event', '--note', 'Building'])).toMatchObject({ code: 0 })
            expect(await workflowReports(0, ['finish', '--status', 'success'])).toMatchObject({ code: 0 })
            expect((await store.getRunDetail(runId))?.status).toBe('succeeded')

            // Dispatch finishes this one itself: the grace for late log lines counts from the database's time.
            const sent = await queuedRun()
            await dispatchRun(ports(), {
                runId: sent,
                target: targetFor(sent),
                attempt: 1,
                fireAndForget: true
            })
            expect((await store.getRunDetail(sent))?.finishedAt?.getTime()).toBeLessThanOrEqual(
                databaseNow().getTime()
            )
            expect(await workflowReports(1, ['event', '--note', 'Cleaned up'])).toMatchObject({ code: 0 })
        }
    )

    it('keeps the first result: a second finish changes nothing and does not fail the step', async () => {
        const runId = await queuedRun()

        await dispatchRun(ports(), { runId, target: targetFor(runId), attempt: 1 })
        await workflowReports(0, ['finish', '--status', 'failure'])

        const again = await workflowReports(0, ['finish', '--status', 'success'])

        expect(again.code).toBe(0)
        expect(again.output).toContain('Grant did not end the run: Run #1 is failed.')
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

    it('holds a release-scoped run lock until the fake provider refuses dispatch', async ({ signal }) => {
        const repository = store
        const provider = fake
        const first = queuedRequest()
        const locked = { ...first, ...runLocks({ scope: 'release' }, first) }
        const nextTarget = { ...first, id: ids.next(), environmentId: 'staging' }
        const next = { ...nextTarget, ...runLocks({ scope: 'release' }, nextTarget) }
        expect(await repository.createRun(locked)).toMatchObject({ created: true })
        expect(await repository.createRun(next)).toMatchObject({
            created: false,
            reason: 'locked',
            holder: { id: locked.id }
        })

        provider.failNext('dispatch', { status: 404 })
        let inFlight: Awaited<ReturnType<Store['getRunDetail']>>
        let competing: Awaited<ReturnType<Store['createRun']>> | undefined
        const setGate = setBeforeProviderDispatch
        setGate(async () => {
            signal.throwIfAborted()
            inFlight = await repository.getRunDetail(locked.id)
            competing = await repository.createRun(next)
        })
        try {
            expect(
                await dispatchRun(ports(), {
                    runId: locked.id,
                    attempt: 1,
                    target: targetFor(locked.id)
                })
            ).toEqual({ kind: 'dispatch_failed' })
        } finally {
            setGate(undefined)
        }
        expect(inFlight).toMatchObject({ status: 'queued', dispatchUncertain: true })
        expect(competing).toMatchObject({ created: false, reason: 'locked', holder: { id: locked.id } })
        expect(await repository.getRunDetail(locked.id)).toMatchObject({
            status: 'dispatch_failed',
            dispatchUncertain: false,
            result: {
                error: {
                    code: 'not_found',
                    providerStatus: 404,
                    message: expect.stringContaining('deploy.yml'),
                    hint: expect.stringContaining('Check the file name')
                }
            }
        })
        expect(provider.runs).toHaveLength(0)
        const replacement = await repository.createRun(next)
        if (!replacement.created) throw new Error('the replacement run was not created after lock release')
        expect(
            await dispatchRun(ports(), {
                runId: next.id,
                target: targetFor(next.id, 'deploy.yml', replacement.run.number),
                attempt: 1
            })
        ).toEqual({ kind: 'running' })
        expect(provider.runs).toHaveLength(1)
        expect(provider.runs[0]?.displayTitle).toContain(`grant:${next.id}`)
        expect(JSON.parse(provider.runs[0]?.inputs.grant_context ?? '{}').runId).toBe(next.id)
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
            afterMs: 16_000,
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

        // GitHub starts the run, but its answer is lost, and its list of runs does not show the run in time.
        fake.failNext('dispatch', { status: 502, afterAccept: true })
        await dispatchRun(ports(), { runId, target: targetFor(runId, 'plain.yml'), attempt: 1 })
        ctx.clock.advance(CORRELATION_WINDOW_MS)
        fake.failNext('runs', { status: 200, body: { workflow_runs: [] } })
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

    it('holds a run GitHub accepted without naming, until the workflow reports its result', async () => {
        await setup({ returnRunDetails: false })
        const runId = await queuedRun()

        await dispatchRun(ports(), { runId, target: targetFor(runId, 'plain.yml'), attempt: 1 })
        ctx.clock.advance(CORRELATION_WINDOW_MS)
        fake.failNext('runs', { status: 200, body: { workflow_runs: [] } })
        expect(
            await reconcileUncertainDispatch(ports(), { runId, target: targetFor(runId, 'plain.yml') })
        ).toMatchObject({ kind: 'pending' })
        expect(await store.getRunDetail(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })

        expect(await workflowReports(0, ['finish', '--status', 'success'])).toMatchObject({ code: 0 })
        expect(await store.getRunDetail(runId)).toMatchObject({
            status: 'succeeded',
            dispatchUncertain: false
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
