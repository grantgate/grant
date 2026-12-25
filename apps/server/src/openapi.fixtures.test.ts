// SPDX-License-Identifier: Apache-2.0
// The route tests rely on this checker to notice a route and its description drifting apart, so it is held
// to what it must refuse.
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { describe as describeRoute, type RouteDoc } from './api-docs.ts'
import { described } from './openapi.fixtures.ts'
import * as byHand from './run-work-routes.docs.ts'
import * as byWorkflow from './runs.docs.ts'

const doc: RouteDoc = {
    id: 'rename',
    summary: 'Rename.',
    caller: 'anyone',
    answers: { 200: z.strictObject({ name: z.string(), tags: z.array(z.string()).default([]) }), 204: null },
    errors: { 409: ['name.taken'] }
}
const takes = z.strictObject({ name: z.string() })
const named = () => Response.json({ name: 'a', tags: [] })

/** A route that answers with whatever the test hands it, reading the body only for a success. */
function app(
    answer: () => Response,
    {
        read = true,
        route = doc,
        body = takes
    }: { read?: boolean; route?: RouteDoc; body?: z.ZodType | null } = {}
) {
    const routes = new Hono()
    routes.post('/things/:id', describeRoute(route, body ?? undefined))
    routes.post('/things/:id', async (c) => {
        const response = answer()
        if (read && response.status < 300) await c.req.text()
        return response
    })

    return described(routes)
}

const send = (to: Hono, body: string | null = '{"name":"a"}') =>
    to.request('/things/1', { method: 'POST', body })
const problem = (status = 409, code: string | undefined = 'name.taken') =>
    new Response(JSON.stringify({ code }), {
        status,
        headers: { 'content-type': 'application/problem+json' }
    })
const refused = () => problem()
const answeredWith = (headers: Record<string, string>) => () =>
    Response.json({ name: 'a', tags: [] }, { headers })

describe('the answer checker', () => {
    it('lets through what the description says', async () => {
        expect((await send(app(named))).status).toBe(200)
        expect((await send(app(() => new Response(null, { status: 204 })))).status).toBe(204)
        expect((await send(app(refused), 'not even JSON')).status).toBe(409)
        // What its body brings, and a failure of the server, need no listing.
        expect((await send(app(() => problem(422, 'validation.failed')))).status).toBe(422)
        expect((await send(app(() => problem(500, 'internal')))).status).toBe(500)
        const optional = app(named, { route: { ...doc, bodyOptional: true } })
        expect((await send(optional, null)).status).toBe(200)
        const headed = app(answeredWith({ etag: '"1"' }), { route: { ...doc, answerHeaders: ['ETag'] } })
        expect((await send(headed)).status).toBe(200)
    })

    it.each<[string, () => Response, string]>([
        ['a field more', () => Response.json({ name: 'a', tags: [], secret: 'b' }), 'does not fit'],
        ['a field less', () => Response.json({ tags: [] }), 'does not fit'],
        ['a field a default would fill in', () => Response.json({ name: 'a' }), 'lacks a field'],
        ['another type', () => Response.json({ name: 1, tags: [] }), 'does not fit'],
        ['another status', () => Response.json({ name: 'a' }, { status: 201 }), 'does not list'],
        ['another content type', () => new Response('{"name":"a"}'), 'the content type text/plain'],
        ['an error of its own', () => new Response('no', { status: 409 }), 'not problem details'],
        ['an ETag it does not name', answeredWith({ etag: '"1"' }), 'an etag header'],
        [
            'a header of Grant it does not name',
            answeredWith({ 'x-grant-revision': '1' }),
            'an x-grant-revision header'
        ]
    ])('refuses %s', async (_, answer, why) => {
        await expect(send(app(answer))).rejects.toThrow(why)
    })

    it.each<[string, number, string | undefined]>([
        ['a code it does not list', 409, 'name.gone'],
        ['a listed code under another status', 404, 'name.taken'],
        ['no code at all', 409, ''],
        ['a server error of its own', 500, 'name.taken'],
        ['what only a signed-in caller can be refused with', 401, 'auth.unauthenticated']
    ])('refuses %s', async (_, status, code) => {
        await expect(send(app(() => problem(status, code)))).rejects.toThrow('does not list')
    })

    it('holds the headers of a refusal to what its description names', async () => {
        const tagged = (headers: Record<string, string>) => () =>
            new Response('{"code":"name.taken"}', {
                status: 409,
                headers: { 'content-type': 'application/problem+json', ...headers }
            })
        const named = (sometimes?: boolean): RouteDoc => ({
            ...doc,
            refusalHeaders: [{ status: 409, code: 'name.taken', name: 'ETag', sometimes }]
        })

        expect((await send(app(tagged({ etag: '"1"' }), { route: named() }))).status).toBe(409)
        expect((await send(app(tagged({}), { route: named(true) }))).status).toBe(409)
        await expect(send(app(tagged({}), { route: named() }))).rejects.toThrow('no etag header')
        await expect(send(app(tagged({ etag: '"1"' })))).rejects.toThrow('an etag header')
        await expect(send(app(tagged({ 'x-grant-revision': '1' }), { route: named() }))).rejects.toThrow(
            'no etag header'
        )
    })

    it('refuses an answer without a header it names', async () => {
        const headed = app(named, { route: { ...doc, answerHeaders: ['ETag'] } })

        await expect(send(headed)).rejects.toThrow('no etag header')
    })

    it('refuses a body that was accepted but is not described', async () => {
        await expect(send(app(named), '{"name":"a","more":1}')).rejects.toThrow('does not take')
        await expect(send(app(named, { body: null }))).rejects.toThrow('none is described')
    })

    it('refuses a success without the body it requires, read or not', async () => {
        await expect(send(app(named), null)).rejects.toThrow('requires')
        await expect(send(app(named, { read: false }), '')).rejects.toThrow('requires')
    })

    it('holds a run’s finish to the description of whoever asked, not to either one', async () => {
        const run = { id: 'r', number: 1, status: 'succeeded' }
        const routes = new Hono()
        routes.post('/runs/:runId/finish', describeRoute(byHand.finish))
        routes.post('/runs/:runId/finish', describeRoute(byWorkflow.finish))
        // As the route of a person answers, the version included, or as that of a workflow.
        routes.post('/runs/:runId/finish', (c) =>
            c.json({ run: c.req.query('as') === 'person' ? { ...run, version: 1 } : run })
        )
        const app = described(routes)
        const finish = (as: string, headers: Record<string, string>) =>
            app.request(`/runs/1/finish?as=${as}`, { method: 'POST', headers })
        const person = { cookie: '__Host-grant_session=p1' }
        const workflow = { authorization: 'Bearer grant_run_x' }

        expect((await finish('person', person)).status).toBe(200)
        expect((await finish('workflow', workflow)).status).toBe(200)
        await expect(finish('workflow', person)).rejects.toThrow('does not fit')
        await expect(finish('person', workflow)).rejects.toThrow('does not fit')
    })

    it('reads nothing of a body ahead of the route', async () => {
        let pulled = false
        const body = new ReadableStream(
            {
                pull(controller) {
                    pulled = true
                    controller.close()
                }
            },
            { highWaterMark: 0 }
        )

        const init = { method: 'POST', body, duplex: 'half' } as RequestInit
        await app(refused, { read: false }).request('/things/1', init)

        expect(pulled).toBe(false)
    })
})
