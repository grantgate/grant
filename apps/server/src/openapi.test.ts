// SPDX-License-Identifier: Apache-2.0
import { readdirSync } from 'node:fs'
import type { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { describedBy, type RouteDoc } from './api-docs.ts'
import { type AppOptions, createApp } from './app.ts'
import { fakeAuth } from './auth.fixtures.ts'

type Identity = NonNullable<AppOptions['identity']>
/** Every optional part given: a new one fails typecheck here until it is, so its routes are looked at. */
type Everything = Required<Identity> & {
    projects: Required<NonNullable<Identity['projects']>>
    tokens: Required<NonNullable<Identity['tokens']>>
}

/** Stands for a port no request here reaches. */
const unused = {} as never
const nothing = () => {}
const unlimited = { max: 1, windowMs: 1, take: () => true }
const stores = { store: unused, clock: unused, ids: unused, log: unused }

const identity: Everything = {
    auth: fakeAuth(new Map()),
    setup: { setup: { getSetupState: async () => ({ completed: true }) } } as never,
    providers: [],
    passkey: false,
    clientIp: () => null,
    setupLimit: unlimited,
    onSetupCompleted: nothing,
    onActivationFailed: nothing,
    projects: {
        ...stores,
        releases: unused,
        onProjectEvent: nothing,
        onConfigEvent: nothing,
        onAccessEvent: nothing
    },
    connections: { ...stores, vault: unused },
    runStart: stores,
    runReads: stores,
    runDecisions: stores,
    runWork: stores,
    tokens: {
        ports: unused,
        projects: unused,
        releases: unused,
        onEvent: nothing,
        announceLimit: unlimited
    }
}

const options = { version: '1.0.0', baseUrl: 'https://grant.example', identity }
/** What the server mounts today: no run callbacks. */
const production = createApp(options)
const all: Required<AppOptions> = { ...options, log: unused, requestIds: unused, runs: unused }
const everything = createApp(all)

/** Left out on purpose: the probes, and Better Auth's own routes. */
const LEFT_OUT = new Set(['GET /healthz', 'GET /readyz', 'GET /api/auth/*', 'POST /api/auth/*'])

/** Described in the next change; the list may only shrink. */
const NOT_YET = new Set([
    'GET /api/v1/projects/:project/releases',
    'POST /api/v1/projects/:project/releases',
    'GET /api/v1/releases/:releaseId',
    'GET /api/v1/connections',
    'POST /api/v1/connections',
    'GET /api/v1/connections/kinds',
    'GET /api/v1/connections/:id',
    'PATCH /api/v1/connections/:id',
    'DELETE /api/v1/connections/:id',
    'POST /api/v1/connections/:id/test',
    'GET /api/v1/tokens',
    'POST /api/v1/tokens',
    'DELETE /api/v1/tokens/:id',
    'GET /api/v1/runs',
    'GET /api/v1/runs/:runId',
    'GET /api/v1/runs/:runId/events',
    'GET /api/v1/projects/:project/runs/:number',
    'POST /api/v1/runs',
    'POST /api/v1/runs/:runId/approve',
    'POST /api/v1/runs/:runId/reject',
    'POST /api/v1/runs/:runId/cancel'
])

/** The handlers of each method and path the app answers, middleware for whole prefixes aside. */
function routesOf(app: Hono) {
    const routes = new Map<string, unknown[]>()

    for (const { method, path, handler } of app.routes) {
        const at = `${method} ${path}`

        if (method !== 'ALL' && !LEFT_OUT.has(at)) {
            routes.set(at, [...(routes.get(at) ?? []), handler])
        }
    }

    return routes
}

const documentOf = async (app: Hono) => (await app.request('/api/v1/openapi.json')).json() as Promise<any>

const operationsOf = (document: any) =>
    Object.entries<Record<string, any>>(document.paths).flatMap(([path, methods]) =>
        Object.entries(methods).map(([method, operation]) => ({
            at: `${method.toUpperCase()} ${path}`,
            path,
            operation
        }))
    )

const operation = (document: any, at: string) =>
    operationsOf(document).find((each) => each.at === at)?.operation

describe('route descriptions', () => {
    it('has a description and a handler for every route that can be mounted', () => {
        const routes = routesOf(everything)
        const wrong = [...routes].flatMap(([at, handlers]) => {
            if (NOT_YET.has(at))
                return handlers.some((handler) => describedBy(handler)) ? [`${at} is listed`] : []
            if (!handlers.some((handler) => describedBy(handler))) return [`${at} has no description`]
            if (handlers.every((handler) => describedBy(handler))) return [`${at} is described, not answered`]
            return []
        })

        expect(wrong).toEqual([])
        expect([...NOT_YET].filter((at) => !routes.has(at))).toEqual([])
    })

    it('has no description that no route carries', async () => {
        const carried = new Set(everything.routes.map(({ handler }) => describedBy(handler)?.doc))
        const files = readdirSync(new URL('.', import.meta.url)).filter((file) => file.endsWith('.docs.ts'))

        expect(files).not.toEqual([])

        for (const file of files) {
            const docs = await import(`./${file.slice(0, -'.docs.ts'.length)}.docs.ts`)

            for (const [name, doc] of Object.entries(docs)) {
                expect(carried.has(doc as RouteDoc), `${file} exports ${name}`).toBe(true)
            }
        }
    })

    it('asks for a credential on exactly the routes that say they need one', async () => {
        const wrong: string[] = []

        for (const [at, handlers] of routesOf(everything)) {
            if (NOT_YET.has(at)) continue
            const [method = '', path = ''] = at.split(' ')
            const open = handlers.some((handler) => describedBy(handler)?.doc.caller === 'anyone')
            const { status } = await everything.request(path.replace(/:\w+/g, 'x'), { method })

            if (open === (status === 401)) wrong.push(`${at} answered ${status}`)
        }

        expect(wrong).toEqual([])
    })
})

describe('GET /api/v1/openapi.json', () => {
    it('answers anyone with a document of the routes this app mounts', async () => {
        const response = await production.request('/api/v1/openapi.json')
        const document = (await response.json()) as any
        const mounted = [...routesOf(production).keys()]
            .filter((at) => !NOT_YET.has(at))
            .map((at) => at.replace(/:(\w+)/g, '{$1}'))

        expect(response.status).toBe(200)
        expect(response.headers.get('content-type')).toBe('application/json')
        expect(
            operationsOf(document)
                .map(({ at }) => at)
                .sort()
        ).toEqual(mounted.sort())
    })

    it.each([
        ['the server', production],
        ['every route', everything]
    ])('is sound for %s: references, operation ids, path parameters, answers', async (_, app) => {
        const document = await documentOf(app)
        const operations = operationsOf(document)
        const references = [...JSON.stringify(document).matchAll(/"\$ref":"([^"]*)"/g)].map(
            ([, to = '']) => to
        )

        expect(document.openapi).toBe('3.1.0')
        expect(document.info).toMatchObject({ title: 'Grant API', version: '1.0.0' })
        expect(references).not.toEqual([])

        for (const reference of references) {
            const [root, ...names] = reference.split('/')

            expect(root, reference).toBe('#')
            expect(
                names.reduce((node, name) => node?.[name], document),
                reference
            ).toBeDefined()
        }

        const ids = operations.map(({ operation }) => operation.operationId)
        expect(new Set(ids).size).toBe(ids.length)

        for (const { at, path, operation } of operations) {
            const templated = [...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => name)
            const given = operation.parameters.filter((parameter: any) => parameter.in === 'path')

            expect(
                given.map((parameter: any) => parameter.name),
                at
            ).toEqual(templated)
            expect(
                given.every((parameter: any) => parameter.required && parameter.description),
                at
            ).toBe(true)
            const named = operation.parameters.map((parameter: any) => `${parameter.in} ${parameter.name}`)

            expect(new Set(named).size, at).toBe(named.length)
            expect(Object.keys(operation.responses).length, at).toBeGreaterThan(1)

            for (const response of Object.values<any>(operation.responses)) {
                expect(response.$ref ?? response.description, at).toBeDefined()
            }

            // A check the schema cannot show would leave a field saying nothing; `envelope` is any JSON.
            const body = operation.requestBody?.content['application/json'].schema

            for (const [field, schema] of Object.entries<object>(body?.properties ?? {})) {
                if (field !== 'envelope') expect(Object.keys(schema), `${at}: ${field}`).not.toEqual([])
            }
        }
    })

    it('says who may call a route and what it takes', async () => {
        const document = await documentOf(production)
        const takes = (at: string) =>
            operation(document, at).parameters.map(
                (parameter: any) => `${parameter.in} ${parameter.name}${parameter.required ? '!' : ''}`
            )

        expect(takes('POST /api/v1/projects/{project}/config/publish')).toContain('header If-Match!')
        expect(takes('GET /api/v1/projects')).toEqual(expect.arrayContaining(['query limit', 'query cursor']))
        expect(takes('POST /api/v1/projects')).toEqual([
            'header x-grant-organization',
            'header x-grant-viewer'
        ])

        const security = (at: string) => operation(document, at).security

        expect(security('GET /api/v1/meta')).toEqual([])
        expect(security('GET /api/v1/me')).toEqual([{ session: [] }])
        expect(security('POST /api/v1/setup')).toEqual([{ setupToken: [], session: [] }])

        const draft = operation(document, 'PUT /api/v1/projects/{project}/config/draft')

        expect(Object.keys(draft.responses)).toEqual(['200', '201', 'default'])
        expect(draft.responses['201'].headers).toHaveProperty('ETag')
        expect(draft.requestBody).toMatchObject({
            required: true,
            content: { 'application/json': { schema: { required: ['document'] } } }
        })
        expect(
            operation(document, 'DELETE /api/v1/projects/{project}/config/draft').responses['204']
        ).toEqual({
            description: 'No content'
        })
    })

    it('adds the run callbacks once they are mounted', async () => {
        const [without, within] = [await documentOf(production), await documentOf(everything)]
        const finish = 'POST /api/v1/runs/{runId}/finish'
        const events = 'POST /api/v1/runs/{runId}/events'

        expect(operation(without, events)).toBeUndefined()
        expect(operation(within, events).security).toEqual([{ runToken: [] }])
        expect(operation(without, finish).security).toEqual([{ session: [] }])
        // One path, two apps: either credential, and either body.
        expect(operation(within, finish).security).toEqual([{ session: [] }, { runToken: [] }])
        expect(operation(within, finish).operationId).toBe('finishRun')
        expect(operation(within, finish).requestBody.content['application/json'].schema.anyOf).toHaveLength(2)
    })

    it('holds nothing of the settings or the request but the version and the name of the cookie', async () => {
        const other = createApp({
            version: '2.0.0',
            baseUrl: 'http://localhost:8080',
            identity: {
                ...identity,
                providers: [{ id: 'oidc', name: 'Acme sign-in' }],
                passkey: true,
                connections: { ...identity.connections, registry: new Map() }
            }
        })
        const one = await documentOf(production)
        const response = await other.request('http://elsewhere.example/api/v1/openapi.json?for=me', {
            headers: { 'x-forwarded-host': 'elsewhere.example', 'x-grant-organization': 'org' }
        })
        const two = (await response.json()) as any
        const cookie = (document: any) => document.components.securitySchemes.session.name

        expect([one.info.version, two.info.version]).toEqual(['1.0.0', '2.0.0'])
        expect([cookie(one), cookie(two)]).toEqual(['__Host-grant_session', 'grant_session'])

        two.info.version = one.info.version
        two.components.securitySchemes.session.name = cookie(one)
        expect(two).toEqual(one)
    })
})
