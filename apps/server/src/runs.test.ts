// SPDX-License-Identifier: Apache-2.0
import { createRunTokens } from '@grantgate/auth'
import type { CallbackResultIssue } from '@grantgate/core'
import { openSqlite } from '@grantgate/db'
import type { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'
import { readResultMode } from './run-dispatch-snapshot.ts'
import { CALLBACK_BODY_LIMIT, MAX_LINK_URL, MAX_LINKS, MAX_NOTE_LENGTH } from './runs.ts'

const ORG = '0193d1f2-0000-7000-8000-0000000000aa'
const PROJECT = '0193d1f2-0000-7000-8000-0000000000bb'
const RELEASE = '0193d1f2-0000-7000-8000-0000000000cc'
const RUN = '0193d1f2-7a00-7000-8000-0000000000c1'
const clock = { now: () => new Date('2026-12-07T08:00:00Z') }
/** What the routes check a token by. In a composition it is `store.databaseTime`, as their writers use. */
const storeClock = { now: async () => clock.now() }

let store: ReturnType<typeof openSqlite>
let app: Hono
let tokens: ReturnType<typeof createRunTokens>
let token: string

/** A test that expects issues takes them out; any other one must leave this empty. */
const issues: CallbackResultIssue[] = []
const onResultIssue = (issue: CallbackResultIssue) => {
    issues.push(issue)
}
const resultMode = ({ orgId, id }: { orgId: string; id: string }) => readResultMode(store, { orgId }, id)

/** Opens a running run whose token expires at `expiresAt`; the routes check it at 2026-12-07 08:00. */
async function open(expiresAt: Date) {
    tokens = createRunTokens()
    const issued = await tokens.issue()

    token = issued.token
    store = openSqlite(':memory:')
    const stamp = clock.now().toISOString()
    // biome-ignore lint/suspicious/noExplicitAny: Store exposes the dialect-specific auth database as unknown.
    const db = (store.authDatabase.db as any).$client

    // The guarded writer checks that the run's project and release still belong to its organization.
    db.prepare(
        'INSERT INTO project (id, org_id, slug, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(PROJECT, ORG, 'fixture', 'Fixture project', stamp, stamp)
    db.prepare(`INSERT INTO release (id, org_id, project_id, release_type_id, tag, version, version_sort,
            status, source, config_revision_id, announced_by, created_at, updated_at)
        VALUES (?, ?, ?, 'web', 'v1', '{}', 'v1', 'ready', 'api', ?, 'test-user', ?, ?)`).run(
        RELEASE,
        ORG,
        PROJECT,
        '0193d1f2-0000-7000-8000-0000000000dd',
        stamp,
        stamp
    )
    app = createApp({
        version: 'test',
        baseUrl: 'https://grant.example.com',
        runs: { results: store, resultMode, tokens, clock: storeClock, onResultIssue }
    })
    await store.createRun({
        id: RUN,
        orgId: ORG,
        projectId: PROJECT,
        actionId: 'deploy',
        releaseId: RELEASE,
        environmentId: null,
        lockKey: null,
        envKey: null,
        envExclusive: false,
        status: 'queued',
        actorId: 'alice',
        source: 'web',
        now: clock.now()
    })
    await store.transition({
        id: RUN,
        from: ['queued'],
        to: 'running',
        now: clock.now(),
        patch: { callbackTokenHash: issued.hash, callbackTokenExpiresAt: expiresAt }
    })
}

// The guarded writer measures the deadline on the database clock, which is the real one here, so a live token
// gets a fixed deadline far beyond it.
beforeEach(() => open(new Date('2099-01-01T00:00:00Z')))

afterEach(() => {
    store.close()
    expect(issues.splice(0)).toEqual([])
})

const post = (path: string, body: string, headers: Record<string, string> = {}) =>
    app.request(`/api/v1/runs/${RUN}/${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
        body
    })

describe('run callback routes', () => {
    it('asks for the run token as a problem document', async () => {
        const response = await app.request(`/api/v1/runs/${RUN}/finish`, { method: 'POST', body: '{}' })

        expect(response.status).toBe(401)
        expect(response.headers.get('content-type')).toBe('application/problem+json')
        expect(response.headers.get('www-authenticate')).toBe('Bearer')
        expect(await response.json()).toMatchObject({
            type: 'https://docs.grantgate.dev/errors/auth.unauthenticated',
            status: 401,
            code: 'auth.unauthenticated',
            instance: `/api/v1/runs/${RUN}/finish`
        })
    })

    it('checks the token before reading the body', async () => {
        let read = false
        // highWaterMark 0: the stream is pulled only when someone reads it.
        const body = new ReadableStream(
            {
                pull(controller) {
                    read = true
                    controller.enqueue(new TextEncoder().encode('not json'))
                    controller.close()
                }
            },
            { highWaterMark: 0 }
        )
        const response = await app.request(`/api/v1/runs/${RUN}/finish`, {
            method: 'POST',
            headers: { authorization: 'Bearer grant_run_wrong', 'content-type': 'application/json' },
            body,
            duplex: 'half'
        } as RequestInit)

        expect(response.status).toBe(401)
        expect(read).toBe(false)
    })

    it.each([
        ['not JSON', 'nope', '', 'invalid_json'],
        ['an unknown status', JSON.stringify({ status: 'done' }), '/status', 'invalid_value'],
        ['an unknown field', JSON.stringify({ status: 'succeeded', extra: 1 }), '', 'unrecognized_keys'],
        [
            'a javascript: link',
            JSON.stringify({ status: 'succeeded', links: [{ label: 'x', url: 'javascript:alert(1)' }] }),
            '/links/0/url',
            'invalid_format'
        ],
        [
            'a NUL character in a note',
            JSON.stringify({ status: 'succeeded', note: `done${String.fromCharCode(0)}soon` }),
            '/note',
            'custom'
        ],
        [
            'an unpaired surrogate in a link label',
            JSON.stringify({ status: 'succeeded', links: [{ label: '\ud800', url: 'https://ci/1' }] }),
            '/links/0/label',
            'custom'
        ]
    ])('refuses %s with the field to fix', async (_, body, pointer, code) => {
        const response = await post('finish', body)

        expect(response.status).toBe(422)
        expect(await response.json()).toMatchObject({
            code: 'validation.failed',
            errors: [expect.objectContaining({ pointer, code })]
        })
        expect((await store.getRunDetail(RUN))?.status).toBe('running')
    })

    it('limits a link label by what was sent, before trimming', async () => {
        const padded = `${' '.repeat(100)}Logs`
        const response = await post(
            'finish',
            JSON.stringify({ status: 'succeeded', links: [{ label: padded, url: 'https://ci/1' }] })
        )

        expect(response.status).toBe(422)
        expect(await response.json()).toMatchObject({
            errors: [expect.objectContaining({ pointer: '/links/0/label' })]
        })
    })

    it('refuses an event with nothing in it', async () => {
        const response = await post('events', '{}')

        expect(response.status).toBe(422)
        expect(await store.listRunEvents(RUN)).toEqual([])
    })

    it('accepts the largest body the schema allows', async () => {
        // Thai is 3 bytes a character in UTF-8; the note alone is about 12 KB.
        const note = 'ก'.repeat(MAX_NOTE_LENGTH)
        const links = Array.from({ length: MAX_LINKS }, (_, i) => ({
            label: `ลิงก์ ${i}`,
            url: `https://ci.example.com/${'x'.repeat(MAX_LINK_URL - 30)}`
        }))
        const response = await post('finish', JSON.stringify({ status: 'succeeded', note, links }))

        expect(response.status).toBe(200)
    })

    it('accepts the bearer scheme in any case', async () => {
        const response = await post('events', JSON.stringify({ note: 'x' }), {
            authorization: `bearer ${token}`
        })

        expect(response.status).toBe(200)
    })

    it('refuses a body over the limit', async () => {
        const response = await post(
            'finish',
            JSON.stringify({ status: 'succeeded', note: 'x'.repeat(CALLBACK_BODY_LIMIT + 1) })
        )

        expect(response.status).toBe(413)
        expect(await response.json()).toMatchObject({
            code: 'request.too_large',
            detail: `A callback body may be at most ${Math.floor(CALLBACK_BODY_LIMIT / 1024)} KB.`
        })
        expect((await store.getRunDetail(RUN))?.status).toBe('running')
    })

    it('answers the run on success', async () => {
        const response = await post('finish', JSON.stringify({ status: 'succeeded', note: 'ok' }))

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ run: { id: RUN, number: 1, status: 'succeeded' } })
        expect(await store.listRunEvents(RUN)).toMatchObject([
            { type: 'status_changed', fromStatus: 'running', toStatus: 'succeeded', actor: 'run_token' }
        ])
    })

    it('stores no credential a workflow sends', async () => {
        // The run's own token, as a pasted log tail would hold it.
        const report = {
            note: `GRANT_CONTEXT token ${token}`,
            links: [{ label: token, url: `https://ci.acme.test/log?token=${token}` }]
        }

        expect((await post('events', JSON.stringify(report))).status).toBe(200)
        expect((await post('finish', JSON.stringify({ status: 'succeeded', ...report }))).status).toBe(200)

        const run = await store.getRunDetail(RUN)
        const events = await store.listRunEvents(RUN)
        const redacted = {
            note: 'GRANT_CONTEXT token [REDACTED:grant-token]',
            links: [
                {
                    label: '[REDACTED:grant-token]',
                    url: 'https://ci.acme.test/log?token=[REDACTED:grant-token]'
                }
            ]
        }
        expect(run?.result).toEqual({ conclusion: 'succeeded', ...redacted })
        expect(events.map((event) => event.payload)).toEqual([redacted, { source: 'callback', ...redacted }])
        expect(JSON.stringify([run?.result, events])).not.toContain(token)
    })

    it('takes an event, then measures the grace on the database clock', async () => {
        const send = () => post('events', JSON.stringify({ note: 'Building' }))
        const added = await send()

        expect(added.status).toBe(200)
        expect(await added.json()).toEqual({ run: { id: RUN, number: 1, status: 'running' } })
        // Finished this instant by the fixed clock, more than 15 minutes ago on the database's.
        const patch = { finishedAt: clock.now() }
        await store.transition({ id: RUN, from: ['running'], to: 'succeeded', now: clock.now(), patch })
        const late = await send()

        expect(late.status).toBe(409)
        expect(await late.json()).toMatchObject({
            code: 'run.invalid_transition',
            detail: 'Run #1 finished more than 15 minutes ago and takes no more events.'
        })
        expect(await store.listRunEvents(RUN)).toMatchObject([
            { type: 'callback_event', actor: 'run_token', payload: { note: 'Building' } }
        ])
    })

    it.each([
        ['finish', { status: 'succeeded' }],
        ['events', { note: 'x' }]
    ])('answers 401 to %s when the database clock says the token expired', async (operation, body) => {
        // Live when the route checks it (08:00), expired on the database's clock.
        await open(new Date('2026-12-07T09:00:00Z'))

        const response = await post(operation, JSON.stringify(body))

        expect(response.status).toBe(401)
        expect(await store.getRunDetail(RUN)).toMatchObject({ status: 'running', version: 2 })
        expect(await store.listRunEvents(RUN)).toEqual([])
        expect(issues.splice(0)).toEqual([{ kind: 'refused', operation, runId: RUN }])
    })

    const contention = Object.assign(new Error('lock timeout'), { code: 'run.busy' })
    const lost = new Error('connect ECONNREFUSED 10.0.0.5:5432')

    it.each([
        ['finish', 'rolled back for contention', { status: 'succeeded' }, contention],
        ['finish', 'could not confirm the write', { status: 'succeeded' }, lost],
        ['events', 'rolled back for contention', { note: 'x' }, contention],
        ['events', 'could not confirm the write', { note: 'x' }, lost]
    ])('asks to send %s again when the store %s', async (operation, _case, sent, error) => {
        const fail = async () => {
            throw error
        }
        const failing = createApp({
            version: 'test',
            baseUrl: 'https://grant.example.com',
            runs: {
                results: {
                    getRunDetail: (id) => store.getRunDetail(id),
                    commitCallbackResult: fail,
                    commitCallbackStart: fail,
                    appendCallbackEvent: fail,
                    recordCallbackMismatch: fail
                },
                resultMode,
                tokens,
                clock: storeClock,
                // The composition root logs this: the caller is never shown the driver's message.
                onResultIssue
            }
        })
        const response = await failing.request(`/api/v1/runs/${RUN}/${operation}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify(sent)
        })
        const body = await response.json()

        expect(response.status).toBe(503)
        expect(response.headers.get('retry-after')).toBe('1')
        expect(body).toMatchObject({ code: 'run.busy', title: 'Not confirmed, send it again' })
        expect(JSON.stringify(body)).not.toContain(error.message)
        expect(issues.splice(0)).toEqual([{ kind: 'unconfirmed', operation, runId: RUN, error }])
        expect(await store.getRunDetail(RUN)).toMatchObject({ status: 'running', version: 2 })
        expect(await store.listRunEvents(RUN)).toEqual([])
    })

    it('asks to send again when the run cannot be read for the token check', async () => {
        const failing = createApp({
            version: 'test',
            baseUrl: 'https://grant.example.com',
            runs: {
                results: {
                    getRunDetail: async () => {
                        throw lost
                    },
                    commitCallbackResult: (input) => store.commitCallbackResult(input),
                    commitCallbackStart: (input) => store.commitCallbackStart(input),
                    appendCallbackEvent: (input) => store.appendCallbackEvent(input),
                    recordCallbackMismatch: (input) => store.recordCallbackMismatch(input)
                },
                resultMode,
                tokens,
                clock: storeClock,
                onResultIssue
            }
        })
        const response = await failing.request(`/api/v1/runs/${RUN}/finish`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ status: 'succeeded' })
        })
        const body = await response.json()

        expect(response.status).toBe(503)
        expect(response.headers.get('retry-after')).toBe('1')
        expect(body).toMatchObject({
            code: 'run.busy',
            detail: 'Grant could not check the run token. Nothing was recorded; send it again.'
        })
        expect(JSON.stringify(body)).not.toContain(lost.message)
        expect(issues.splice(0)).toEqual([
            { kind: 'unread', operation: 'authenticate', runId: RUN, error: lost, recorded: false }
        ])
        expect((await store.getRunDetail(RUN))?.status).toBe('running')
    })

    it('is not mounted without run ports', async () => {
        const bare = createApp({ version: 'test', baseUrl: 'https://grant.example.com' })

        expect((await bare.request(`/api/v1/runs/${RUN}/finish`, { method: 'POST' })).status).toBe(404)
    })
})
