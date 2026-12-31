// SPDX-License-Identifier: Apache-2.0
// What becomes of a run.dispatch job, by what the preflight and dispatchRun answer.

import { createRunTokens } from '@grantgate/auth'
import { github as githubModule } from '@grantgate/connector-github'
import type { ConnectorModule } from '@grantgate/connector-sdk'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { projectSecretVault } from './project-secret-vault.ts'
import { exec, ids, orgId, projectId, requester, setUp, store, tearDown } from './run-decision.fixtures.ts'
import {
    actionFor,
    connect,
    deliver,
    eventsOf,
    everythingKept,
    forgetRetryDeadline,
    github,
    HTTP_URL,
    issued,
    job,
    logs,
    PROVIDERS,
    projectVault,
    queueClock,
    queuedFor,
    queuedRun,
    received,
    redeliver,
    run,
    runtime,
    SECRET,
    sends,
    startProviders,
    target
} from './run-dispatch-job.fixtures.ts'

beforeEach(async () => {
    await setUp()
    await startProviders()
})
afterEach(async () => {
    // Each line says which run it is about.
    for (const line of logs) expect(line.fields).toMatchObject({ runId: expect.any(String) })
    await tearDown()
})

const succeeded = { status: 'succeeded', attempts: 1, lastError: null }
/** Waiting to be delivered again, without an attempt used. */
const deferred = { status: 'pending', attempts: 0, lastError: null }
const waitOf = async () => (await job()).runAt.getTime() - queueClock.now().getTime()

describe.each(PROVIDERS)('a queued run sent to %s', (provider) => {
    it('is sent once, however often its job is delivered', async () => {
        const runId = await queuedFor(provider)

        expect(await deliver()).toBe(1)

        expect(sends(provider)).toBe(1)
        expect(await job()).toMatchObject(succeeded)
        const sent = await run(runId)
        expect(sent).toMatchObject({ status: 'running', dispatchUncertain: false, result: null })
        expect(sent.externalRef?.id).toBe(provider === 'github' ? String(github.runs[0]?.id) : runId)
        // The provider was given the token whose hash the run keeps.
        const context =
            provider === 'github'
                ? (github.runs[0]?.inputs.grant_context as string)
                : Buffer.from(received[0]?.headers.get('x-grant-context') ?? '', 'base64url').toString()
        const { token } = JSON.parse(context) as { token: string }
        expect(token).toBe(issued.at(-1))
        expect(await createRunTokens().verify(token, sent.callbackTokenHash as string)).toBe(true)

        redeliver()
        await deliver()
        expect(sends(provider)).toBe(1)
        expect(await job()).toMatchObject({ status: 'succeeded' })
    })

    it('is left to the reconciler when the provider may have taken it', async () => {
        const runId = await queuedFor(provider)
        if (provider === 'github') github.failNext('dispatch', { status: 502 })
        else target.answer = () => new Response(null, { status: 502 })

        await deliver()

        expect(await job()).toMatchObject(succeeded)
        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })
        redeliver()
        await deliver()
        expect(sends(provider)).toBe(1)
    })

    it('records what the provider refused, and ends there', async () => {
        const runId = await queuedFor(provider)
        if (provider === 'github') github.failNext('dispatch', { status: 404 })
        else target.answer = () => new Response(null, { status: 404 })

        await deliver()

        expect(await job()).toMatchObject(succeeded)
        expect(await run(runId)).toMatchObject({
            status: 'dispatch_failed',
            result: { error: { code: 'not_found', providerStatus: 404 } }
        })
        expect(sends(provider)).toBe(1)
    })
})

// Said only of a send like this, through core: the page reads it beside Grant's advice.
describe('a dispatch GitHub redirects', () => {
    it('is held with an error that keeps what the redirect is called', async () => {
        const runId = await queuedFor('github')
        github.failNext('dispatch', { status: 307, headers: { location: 'https://elsewhere.acme.example' } })

        await deliver()

        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: true })
        expect((await eventsOf(runId)).find(([type]) => type === 'error')?.[1]).toMatchObject({
            message: expect.stringContaining('GitHub redirected the dispatch request.'),
            words: {
                message: [{ id: 'github.redirected' }],
                hint: [{ id: 'failure.look_before_another' }]
            }
        })
    })
})

describe('a provider that asks to wait', () => {
    const limited = () => github.failNext('dispatch', { status: 429, headers: { 'retry-after': '30' } })

    it('is waited for without using an attempt of the job', async () => {
        const runId = await queuedFor('github')
        limited()

        await deliver()

        expect(await job()).toMatchObject(deferred)
        expect(await waitOf()).toBeGreaterThan(30_000)
        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: false })

        // Delivered again before its time: the deadline on the run holds it back, whatever the queue did.
        redeliver()
        await deliver()
        expect(sends('github')).toBe(1)
        expect(await job()).toMatchObject(deferred)

        forgetRetryDeadline()
        redeliver()
        await deliver()
        expect(sends('github')).toBe(2)
        expect(await run(runId)).toMatchObject({ status: 'running' })
        expect((await eventsOf(runId)).filter(([type]) => type === 'dispatch_attempt')).toMatchObject([
            ['dispatch_attempt', { attempt: 1 }],
            ['dispatch_attempt', { attempt: 2 }]
        ])
    })

    it('is asked at most four times, as the run records, whatever the job says', async () => {
        const runId = await queuedFor('github')

        for (const attempt of [1, 2, 3, 4]) {
            github.failNext('dispatch', { network: 'connect' })
            forgetRetryDeadline()
            redeliver()
            await deliver()
            expect(await job()).toMatchObject(attempt < 4 ? deferred : succeeded)
        }

        expect(sends('github')).toBe(4)
        expect(await run(runId)).toMatchObject({
            status: 'dispatch_failed',
            callbackTokenHash: null,
            result: { error: { code: 'unavailable' } }
        })
    })
})

describe('a job with nothing to send', () => {
    it('ends a run whose template cannot be rendered, saying where', async () => {
        const runId = await queuedFor('http', { mapping: { tag: '{{ release.fields.nope }}' } })

        await deliver()

        expect(await job()).toMatchObject(succeeded)
        expect(sends('http')).toBe(0)
        const ended = await run(runId)
        expect(ended).toMatchObject({ status: 'dispatch_failed', callbackTokenHash: null, timeoutAt: null })
        expect(ended.result?.error).toEqual({
            code: 'dispatch_template_failed',
            message: expect.stringContaining('`mapping.tag`'),
            words: {
                id: 'failure.template',
                params: { where: '`mapping.tag`', action: 'ship', why: 'TPL111', not: 'sent' }
            }
        })
        expect(issued).toEqual([])
    })

    it('ends a run the preflight refuses', async () => {
        const runId = await queuedFor('github')
        exec("UPDATE release SET status = 'superseded', row_version = row_version + 1")

        await deliver()

        expect(await job()).toMatchObject(succeeded)
        expect(await run(runId)).toMatchObject({
            status: 'dispatch_failed',
            result: { error: { code: 'dispatch_release_unavailable' } }
        })
        expect(sends('github')).toBe(0)
    })

    it('leaves a run that is no longer queued', async () => {
        const runId = await queuedFor('github')
        exec("UPDATE run SET status = 'cancelled'")

        await deliver()

        expect(await job()).toMatchObject(succeeded)
        expect(await run(runId)).toMatchObject({ status: 'cancelled', version: 1 })
        expect(sends('github')).toBe(0)
    })

    it('ends a run of a kind this Grant cannot run', async () => {
        const runId = await queuedRun({ executor: { kind: 'grant.internal' } })

        await deliver()

        expect(await run(runId)).toMatchObject({
            status: 'dispatch_failed',
            result: { error: { code: 'dispatch_executor_unavailable' } }
        })
    })

    it('takes a connector that throws while it is created as one that sent nothing', async () => {
        const runId = await queuedFor('github')
        const broken: ConnectorModule = {
            ...githubModule,
            create: () => {
                throw new Error(`cannot start with ${SECRET}`)
            }
        }

        await deliver({ modules: new Map([['github', broken]]) })

        expect(await run(runId)).toMatchObject({
            status: 'dispatch_failed',
            callbackTokenHash: null,
            result: { error: { code: 'dispatch_executor_unavailable' } }
        })
        expect(logs).toContainEqual({
            fields: expect.objectContaining({ runId, errorName: 'Error' }),
            message: 'a connector could not be started'
        })
        expect(JSON.stringify(logs)).not.toContain(SECRET)
    })

    it('dies when it names no run', async () => {
        await queuedFor('github')
        exec("UPDATE job SET payload = '{}'")

        await deliver()

        expect(await job()).toMatchObject({ status: 'dead', lastError: { code: 'invalid_payload' } })
        // There is no run for its lines to name.
        logs.length = 0
    })
})

describe('what a claim keeps for a later lookup', () => {
    const claimOf = async (runId: string) =>
        (await eventsOf(runId)).find(([type]) => type === 'dispatch_attempt')?.[1]

    it('is the request that is sent, without its token, its mapped values or anyone’s name', async () => {
        const runId = await queuedFor('github')
        await deliver()

        const lookup = (await claimOf(runId))?.lookup

        expect(lookup).toMatchObject({
            run: { id: runId, actor: { label: '' } },
            action: { id: 'ship' },
            config: { repo: 'acme/app', workflow: 'deploy.yml' }
        })
        expect(lookup).not.toHaveProperty('grantContext')
        expect(lookup).not.toHaveProperty('mapping')
        expect(JSON.stringify(lookup)).not.toContain(issued[0])
    })

    it('is nothing for an executor that cannot look for a run', async () => {
        const runId = await queuedFor('http')
        await deliver()

        expect(await claimOf(runId)).toEqual({ attempt: 1 })
    })
})

describe('a connection changed while its run is being prepared', () => {
    it('sends nothing to the address it was read with, and sends to the new one on the retry', async () => {
        const runId = await queuedFor('http')
        const read = runtime.store.readConnectionSecret
        let moved = false
        const moving: typeof runtime = {
            ...runtime,
            store: {
                ...runtime.store,
                // Another person changes the base URL, and types the secret for it, after the run was claimed.
                async readConnectionSecret(scope, connectionId, name) {
                    if (!moved) {
                        moved = true
                        await store.updateConnection(scope, {
                            id: connectionId,
                            expectedRowVersion: 1,
                            config: { baseUrl: `${HTTP_URL}/moved` },
                            movesAddress: { confirmed: 0 },
                            by: requester,
                            now: new Date()
                        })
                    }

                    return read(scope, connectionId, name)
                }
            }
        }

        await deliver({ runtime: moving })

        expect(received).toEqual([])
        expect(await run(runId)).toMatchObject({ status: 'queued', dispatchUncertain: false })

        forgetRetryDeadline()
        redeliver()
        await deliver({ runtime: moving })

        expect(received.map((request) => request.url)).toEqual([`${HTTP_URL}/moved/deploy`])
        expect(await run(runId)).toMatchObject({ status: 'running' })
    })
})

describe('a limit set on a connection between the judgement and the claim', () => {
    it.each([
        ['dispatch_connection_not_allowed', { projectIds: [] }],
        ['dispatch_connection_protected_only', { protectedOnly: true }]
    ])('is not passed by: the run is judged again and ends %s', async (code, limits) => {
        const runId = await queuedFor('http')
        let set = false
        /** Another person's write lands after the preflight has read the connection. */
        const getConnection: typeof store.getConnection = async (scope, id) => {
            const read = await store.getConnection(scope, id)
            if (!set) {
                set = true
                const by = { by: requester, now: new Date(), movesAddress: false as const }
                await store.updateConnection(scope, { id, expectedRowVersion: 1, ...limits, ...by })
            }

            return read
        }

        await deliver({ store: { ...store, getConnection } })

        expect(received).toEqual([])
        expect(await run(runId)).toMatchObject({ status: 'dispatch_failed', result: { error: { code } } })
    })
})

describe('a value the run’s project keeps', () => {
    const OWN = 'sentinel-project-secret-9a2e'

    it('is what is sent, and nothing kept or logged holds it', async () => {
        const connectionId = await connect('http')
        const runId = await queuedRun(
            actionFor('http', connectionId, {
                executor: {
                    kind: 'http.request',
                    connection: connectionId,
                    config: {
                        path: '/deploy',
                        auth: { type: 'bearer', secret: '{{ secrets.API_TOKEN }}' },
                        runRef: { pointer: '/id', urlPointer: '/url' }
                    }
                }
            })
        )
        const secretId = ids.next()
        const at = { orgId, projectId, connectionId, name: 'API_TOKEN', secretId, version: 1 }
        const written = await store.writeProjectSecret(
            { orgId },
            {
                projectId,
                connectionId,
                connectionRowVersion: 1,
                secret: {
                    id: secretId,
                    name: 'API_TOKEN',
                    version: 1,
                    ...projectSecretVault(projectVault).sealFor(at, OWN)
                },
                by: requester,
                now: new Date()
            }
        )

        expect(written).toBe('written')
        // The target says back what it was sent, where Grant keeps what it is told.
        target.answer = () => Response.json({ id: OWN, url: `${HTTP_URL}/runs/${OWN}` })

        await deliver()

        expect(received.map((request) => request.headers.get('authorization'))).toEqual([`Bearer ${OWN}`])
        expect(await run(runId)).toMatchObject({ status: 'running', externalRef: { id: runId } })
        expect(everythingKept()).not.toContain(OWN)
    })
})
