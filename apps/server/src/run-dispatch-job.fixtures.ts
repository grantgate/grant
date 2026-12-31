// SPDX-License-Identifier: Apache-2.0
// For tests of the run.dispatch job: runs started through the API on a real SQLite store, delivered by the
// real job runner to the real handler and connectors. Only GitHub, the HTTP target and the vault are fakes.

import { createRunTokens } from '@grantgate/auth'
import { createTestContext, type FakeGitHub, fakeGitHub } from '@grantgate/connector-sdk/testing'
import type { RunTokens } from '@grantgate/core'
import type { JobRow } from '@grantgate/db'
import { expect } from 'vitest'
import { type ConnectorRuntimeOptions, memoryKv } from './connector-runtime.ts'
import { createJobRunner } from './jobs.ts'
import {
    answer,
    BASE,
    exec,
    ids,
    orgId,
    publish,
    requester,
    requestTime,
    rows,
    start,
    store
} from './run-decision.fixtures.ts'
import { type RunDispatchJobOptions, runDispatchHandler } from './run-dispatch-job.ts'
import { createSecretVault } from './secret-vault.ts'

export const PROVIDERS = ['github', 'http'] as const
export type Provider = (typeof PROVIDERS)[number]

export const HTTP_URL = 'https://deploy.acme.example'
/** The vault of the values projects keep, which tests seal with. */
export const projectVault = createSecretVault([Buffer.alloc(32, 5).toString('base64')])
/** What the HTTP connection's secret holds: nothing may keep or say it. */
export const SECRET = 'sentinel-secret-5c1f'

export let github: FakeGitHub
/** The dispatches GitHub was asked for, whether it took them or not. */
export let asked: Request[]
/** Acts on a dispatch request before GitHub sees it; a Response it gives is answered in GitHub's place. */
export let beforeGitHub: { act: (request: Request) => unknown }
/** The requests the HTTP target got, and what it answers. */
export let received: Request[]
export let target: { answer: (request: Request) => Response | Promise<Response> }
/** Every log line of the job runner, the handler and the connectors. */
export let logs: { fields: object; message: string }[]
/** Every run token issued. */
export let issued: string[]
export let runtime: ConnectorRuntimeOptions
/** The queue's time. It stands still, past when a run's first job is due, until a test moves it. */
let queueNow: number

export const queueClock = { now: () => new Date(queueNow) }
export const later = (ms: number) => {
    queueNow += ms
}

const record = (fields: object, message: string) => logs.push({ fields, message })
export const log = { warn: record, error: record }
const logger = (message: string, fields: object = {}) => {
    logs.push({ fields, message })
}

export const tokens: RunTokens = {
    ...createRunTokens(),
    async issue() {
        const made = await createRunTokens().issue()
        issued.push(made.token)
        return made
    }
}

/** After `setUp` of the run fixtures: the providers and the runtime the connectors are given. */
export async function startProviders() {
    // A claim holds for the minute its run was judged in. A minute that turns in between costs a test one.
    const transition = store.transition.bind(store)
    const timeWindow = { from: 0, until: Number.MAX_SAFE_INTEGER }
    store.transition = (change) => transition(change.timeWindow ? { ...change, timeWindow } : change)
    queueNow = Date.now() + 10_000
    logs = []
    issued = []
    received = []
    asked = []
    beforeGitHub = { act: () => {} }
    target = { answer: () => new Response(null, { status: 202 }) }
    github = await fakeGitHub({
        now: () => new Date(),
        repos: {
            'acme/app': {
                installationId: 41,
                workflows: {
                    'deploy.yml': {
                        inputs: ['tag', 'grant_context'],
                        runName: (inputs) =>
                            `deploy · grant:${(JSON.parse(inputs.grant_context ?? '{}') as { runId: string }).runId}`
                    }
                }
            }
        }
    })
    const clock = { now: () => new Date() }
    const { http } = createTestContext({
        fakes: [
            {
                url: github.url,
                async fetch(request) {
                    if (request.method === 'POST' && new URL(request.url).pathname.endsWith('/dispatches')) {
                        asked.push(request.clone())
                        const instead = await beforeGitHub.act(request)
                        if (instead instanceof Response) return instead
                    }
                    return github.fetch(request)
                }
            },
            {
                url: HTTP_URL,
                async fetch(request) {
                    received.push(request.clone())
                    return target.answer(request)
                }
            }
        ]
    })
    const secrets: Record<string, string> = {
        PRIVATE_KEY: github.privateKeyPkcs1Pem,
        API_TOKEN: SECRET,
        // A basic auth user name that is also part of the HTTP target's address.
        API_USER: 'acme'
    }
    runtime = {
        store: {
            readProjectSecret: (scope, place) => store.readProjectSecret(scope, place),
            readConnectionSecret: async (scope, connectionId, name) => {
                const connection = await store.getConnection(scope, connectionId)
                const sealed = { id: name, name, version: 1, ciphertext: '', wrappedDek: '', kekId: '' }

                return (
                    connection && {
                        connectionRowVersion: connection.rowVersion,
                        secret: secrets[name] === undefined ? null : { ...sealed, fingerprint: '' }
                    }
                )
            }
        },
        // A project's value is sealed for real, as the routes keep it; a connection's is stood in for.
        vault: {
            open: (slot, sealed) =>
                slot.scope ? projectVault.open(slot, sealed) : (secrets[slot.secretId] as string)
        },
        http,
        baseUrl: BASE,
        clock,
        log: { debug: logger, info: logger, warn: logger, error: logger },
        kv: memoryKv(clock)
    }
}

/** How many times the provider was asked to start something. */
export const sends = (provider: Provider) => (provider === 'github' ? asked : received).length

export async function connect(provider: Provider) {
    const id = ids.next()
    await store.createConnection({
        id,
        orgId,
        kind: provider,
        name: `Acme ${provider} ${id}`,
        config:
            provider === 'github' ? { apiUrl: github.url, clientId: github.clientId } : { baseUrl: HTTP_URL },
        connectorVersion: '0.0.0',
        createdBy: requester,
        now: requestTime,
        secrets: []
    })
    return id
}

export const actionFor = (provider: Provider, connection: string, more: object = {}) => ({
    executor:
        provider === 'github'
            ? {
                  kind: 'github.workflow_dispatch',
                  connection,
                  config: { repo: 'acme/app', workflow: 'deploy.yml', ref: 'main' }
              }
            : {
                  kind: 'http.request',
                  connection,
                  config: { path: '/deploy', auth: { type: 'bearer', secret: '{{ secrets.API_TOKEN }}' } }
              },
    mapping: { tag: '{{ release.tag }}' },
    ...more
})

/** A run queued through the API under the given action, which needs no approval. */
export async function queuedRun(action: object) {
    await publish({ action: { guards: {}, ...action } })
    const started = await answer(start())
    expect(started).toMatchObject({ http: 201, run: { status: 'queued' } })
    return started.run?.id as string
}

export async function queuedFor(provider: Provider, more: object = {}) {
    return queuedRun(actionFor(provider, await connect(provider), more))
}

export const handlerWith = (options: Partial<RunDispatchJobOptions> = {}) =>
    runDispatchHandler({ store, runtime, tokens, clock: queueClock, log, ...options })

/** One poll of a job runner with the handler, to its end. */
export async function deliver(options: Partial<RunDispatchJobOptions> = {}) {
    const runner = createJobRunner({
        store,
        handlers: { 'run.dispatch': handlerWith(options) },
        worker: ids.next(),
        concurrency: 1,
        pollMs: 1,
        clock: queueClock,
        log,
        random: () => 0
    })
    const claimed = await runner.poll()
    await runner.idle()
    return claimed
}

export async function job(): Promise<JobRow> {
    const found = (await store.listJobs()).find((each) => each.type === 'run.dispatch')
    if (!found) throw new Error('the run has no dispatch job')
    return found
}

export const run = async (id: string) => {
    const found = await store.getRunDetail(id)
    if (!found) throw new Error('the run is gone')
    return found
}

export const eventsOf = async (id: string) =>
    (await store.listRunEvents(id)).map((event) => [event.type, event.payload] as const)

/** Put the job back as the queue would hold it after its claim lapsed or its time came. */
export const redeliver = () => {
    exec("UPDATE job SET status = 'pending', locked_by = NULL, locked_until = NULL, finished_at = NULL")
    later(10 * 60_000)
}

/** A provider asked to wait; the database's clock cannot be moved, so the wait is taken back instead. */
export const forgetRetryDeadline = () =>
    exec("UPDATE run SET executor_state = json_remove(executor_state, '$.retryNotBeforeMs')")

/** All that was stored or logged, to look for what never may be. */
export const everythingKept = () =>
    JSON.stringify([
        rows('SELECT * FROM run'),
        rows('SELECT * FROM run_event'),
        rows('SELECT * FROM job'),
        logs
    ])
