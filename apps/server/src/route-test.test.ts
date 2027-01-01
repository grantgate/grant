// SPDX-License-Identifier: Apache-2.0
// POST /api/v1/projects/{project}/routes/test on SQLite: where an event picked by hand would go.

import { SCHEMA_VERSION } from '@grantgate/config-model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { z } from 'zod'
import { asIfSent } from './rate-limit.fixtures.ts'
import type { routesTested } from './route-test.docs.ts'
import {
    appFor,
    BASE,
    clock,
    grant,
    ids,
    orgId,
    person,
    projectId,
    publish,
    requester,
    requestTime,
    rev,
    setUp,
    store,
    tearDown
} from './run-decision.fixtures.ts'

vi.mock('./rate-limit.ts', async (original) =>
    (await import('./rate-limit.fixtures.ts')).watchedRateLimit(original)
)

/** Where a test is held while it runs, for another to be sent beside it. */
const held = vi.hoisted(() => ({ pause: async () => {} }))
vi.mock('./tag-test.ts', async (original) => ({
    ...(await original<object>()),
    pause: () => held.pause()
}))

type Tested = z.infer<typeof routesTested>

// Of a kind that needs no connection, for the configuration to publish.
const chat = (id: string) => ({ id, kind: 'webhook', target: id })
const configured = () =>
    publish({
        project: { defaultChannel: 'releases' },
        channels: [chat('releases'), chat('oncall')],
        routing: [
            { id: 'failures', when: "event.status == 'failed'", channels: ['oncall'], stop: true },
            { id: 'mine', when: "event.actor.name == 'Ann'", channels: ['oncall'] }
        ]
    })

beforeEach(async () => {
    await setUp()
    await configured()
})
afterEach(tearDown)

const build = () => appFor({ routeTest: { store, roles: store, clock } })
const published = async () => (await store.getPublished(projectId))?.document as Record<string, unknown>

async function tried(
    body: unknown,
    { by = requester as string | null, app = build(), project = 'web', headers = {} } = {}
) {
    const response = await app.request(`${BASE}/api/v1/projects/${project}/routes/test`, {
        method: 'POST',
        headers: {
            origin: BASE,
            'content-type': 'application/json',
            ...(by && { cookie: `__Host-grant_session=${by}` }),
            ...headers
        },
        body: typeof body === 'string' ? body : JSON.stringify(body)
    })
    const answered = (await response.json()) as Tested & {
        code?: string
        detail?: string
        errors?: { pointer: string }[]
    }
    return { http: response.status, headers: response.headers, body: answered }
}

const failed = { event: 'run.finished', status: 'failed', releaseType: 'web', environment: 'staging' }
const ready = { event: 'release.ready', releaseType: 'web' }

describe('trying the routes of a draft', () => {
    it('answers what names why a route cannot be judged', async () => {
        const document = await published()
        const routing = [{ id: 'bad', when: "event.status.matches('(')", channels: ['oncall'] }]

        const { body } = await tried({ document: { ...document, routing }, ...ready })

        expect(body.routes).toEqual([
            {
                id: 'bad',
                result: 'failed',
                message: expect.stringContaining('RE2'),
                words: {
                    id: 'EXP-130.regex_reason',
                    params: { pattern: '(', reason: 'missing closing )' }
                }
            }
        ])
    })

    it('says which routes match and who gets the card', async () => {
        const document = await published()

        expect((await tried({ document, ...failed })).body).toEqual({
            revisionId: null,
            routes: [
                { id: 'failures', result: 'matched' },
                { id: 'mine', result: 'not_reached' }
            ],
            channels: [{ id: 'oncall', sure: true, routes: ['failures'], default: false, actions: [] }]
        })
        expect((await tried({ document, ...ready })).body.routes.map((route) => route.result)).toEqual([
            'not_matched',
            'not_matched'
        ])
    })

    it('says what depends on what is not picked', async () => {
        const { body } = await tried({ document: await published(), ...failed, status: 'succeeded' })

        expect(body.routes.map((route) => route.result)).toEqual(['not_matched', 'depends'])
        expect(body.channels).toMatchObject([
            { id: 'oncall', sure: false, default: false },
            { id: 'releases', sure: false, default: true }
        ])
    })

    it('reads the open draft where none is sent', async () => {
        const id = ids.next()
        const document = { ...(await published()), routing: [] }
        const written = {
            id,
            orgId,
            projectId,
            baseRevisionId: rev,
            document,
            schemaVersion: SCHEMA_VERSION
        }
        expect(await tried(ready)).toMatchObject({ http: 404, body: { code: 'config.no_draft' } })
        await store.openDraft({ ...written, authorId: requester, now: requestTime })

        expect((await tried(ready)).body).toMatchObject({
            revisionId: id,
            routes: [],
            channels: [{ id: 'releases', default: true }]
        })
    })

    it.each([
        [{ event: 'run.finished', releaseType: 'web' }, '/status'],
        [{ ...ready, status: 'failed' }, '/status'],
        [{ ...ready, releaseType: 'ios' }, '/releaseType'],
        [{ ...ready, environment: 'staging' }, '/environment'],
        [{ ...ready, action: 'native' }, '/action'],
        [{ ...failed, environment: 'nowhere' }, '/environment'],
        [{ ...failed, action: 'nothing' }, '/action']
    ])('refuses %o, naming what is wrong', async (asked, pointer) => {
        const answer = await tried({ document: await published(), ...asked })

        expect(answer).toMatchObject({
            http: 422,
            body: { code: 'validation.failed', errors: [{ pointer }] }
        })
        expect(answer.body.detail).toBeTruthy()
    })

    it('names a status the event is not read with, and what is not there where nothing is', async () => {
        const document = await published()
        const why = async (asked: object) => {
            const { body } = await tried({ document, ...asked })

            return (body as { words?: { detail: unknown[] } }).words?.detail
        }

        expect(await why({ ...ready, status: 'failed' })).toEqual([
            { id: 'route.test.status', params: { event: 'release.ready', statuses: ['ready'] } }
        ])
        expect(await why({ ...failed, action: 'nothing' })).toMatchObject([{ id: 'route.test.absent' }])
        const bare = { ...document, actions: [], routing: [] }
        const none = await tried({ document: bare, ...failed, action: 'nothing' })

        expect((none.body as { words?: { detail: unknown[] } }).words?.detail).toContainEqual({
            id: 'route.test.absent_none',
            params: { kind: 'action', id: 'nothing' }
        })
    })

    it('says what is wrong with what it was sent', async () => {
        expect(await tried('not json')).toMatchObject({
            http: 422,
            body: { code: 'validation.failed', words: { detail: [{ id: 'validation.failed.route_test' }] } }
        })
        expect(await tried({ ...ready, event: 'environment.frozen' })).toMatchObject({ http: 422 })
        // What was asked of and is not there, each reason named for the page that shows them in one line.
        const absent = await tried({
            document: await published(),
            ...ready,
            releaseType: 'nothing',
            environment: 'nowhere'
        })
        expect(absent.body).toMatchObject({
            words: {
                title: [{ id: 'validation.failed.test' }],
                detail: [
                    { id: 'route.test.absent', params: { kind: 'releaseType', id: 'nothing' } },
                    { id: 'route.test.not_of_release', params: { what: 'environment' } }
                ]
            }
        })
        expect(await tried({ document: { schemaVersion: SCHEMA_VERSION }, ...ready })).toMatchObject({
            http: 422,
            body: { code: 'config.invalid', words: { id: 'config.invalid.route_document' } }
        })
        expect(await tried(`{"document": "${'x'.repeat(520 * 1024)}"}`)).toMatchObject({
            http: 413,
            body: { code: 'request.too_large', words: { id: 'request.too_large.route_test' } }
        })
    })

    it('answers only who may configure the project', async () => {
        const asked = { document: await published(), ...ready }
        const member = person('member')
        await grant(member, ['deployer'])

        expect(await tried(asked, { by: member })).toMatchObject({
            http: 403,
            body: { code: 'auth.forbidden', words: { id: 'auth.forbidden.configure_routes' } }
        })
        expect((await tried(asked, { by: null })).http).toBe(401)
        expect((await tried(asked, { by: person('owner', { org: ids.next() }) })).http).toBe(404)
        expect((await tried(asked, { headers: { origin: 'https://elsewhere.test' } })).http).toBe(403)
        expect((await tried(asked, { project: 'other' })).http).toBe(404)
        await grant(member, ['builder'])
        const allowed = await tried(asked, { by: member })
        expect(allowed.http).toBe(200)
        expect(allowed.headers.get('cache-control')).toBe('no-store')
    })

    it('runs one test at a time', async () => {
        let release: () => void = () => {}
        let begun: () => void = () => {}
        const running = new Promise<void>((resolve) => {
            begun = resolve
        })
        held.pause = () => {
            begun()
            return new Promise<void>((resolve) => {
                release = resolve
            })
        }
        const app = build()
        const asked = { document: await published(), ...ready }
        const first = tried(asked, { app })
        await running
        const second = await tried(asked, { app })

        expect(second).toMatchObject({
            http: 429,
            body: { code: 'rate_limited', words: { id: 'rate_limited.route_test_running' } }
        })
        expect(second.headers.get('retry-after')).toBe('5')
        release()
        expect((await first).http).toBe(200)
        held.pause = async () => {}
        expect((await tried(asked, { app })).http).toBe(200)
    })

    it('takes 30 tests a minute from a person', async () => {
        const app = build()
        const document = await published()
        const mine = () => tried({ document, ...ready }, { app })
        expect((await asIfSent(29, mine)).http).toBe(200)
        expect((await mine()).http).toBe(200)

        const over = await mine()

        expect(over).toMatchObject({
            http: 429,
            body: { code: 'rate_limited', words: { id: 'rate_limited.route_tests', params: { max: 30 } } }
        })
        expect(over.headers.get('retry-after')).toBe('60')
    })
})
