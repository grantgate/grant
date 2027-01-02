// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync } from 'node:fs'
import type { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { describedBy, type RouteDoc } from './api-docs.ts'
import { type ApiDocument, KEYWORDS } from './api-reference.ts'
import { type AppOptions, createApp } from './app.ts'
import { fakeAuth } from './auth.fixtures.ts'
import { described } from './openapi.fixtures.ts'
import { errorsOf } from './openapi.ts'

type Identity = NonNullable<AppOptions['identity']>
/** Every optional part given: a new one fails typecheck here until it is, so its routes are looked at. */
type Everything = Required<Identity> & {
    projects: Required<NonNullable<Identity['projects']>>
    tokens: Required<NonNullable<Identity['tokens']>>
}

/** Stands for a port no request here reaches. */
const unused = {} as never
const nothing = () => {}
const unlimited = { max: 1, windowMs: 1, take: () => true, spent: () => false }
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
    dryRun: {
        ...stores,
        roles: unused,
        baseUrl: 'https://grant.example',
        privateAccess: { cidrs: [], hostnames: [] }
    },
    releaseActions: stores,
    ruleTest: { ...stores, roles: unused },
    routeTest: { ...stores, roles: unused },
    channelTest: {
        ...stores,
        roles: unused,
        notifierFor: unused,
        pace: unused,
        log: unused
    },
    setupChecklist: { ...stores, roles: unused },
    runReads: stores,
    overview: stores,
    runDecisions: stores,
    runWork: stores,
    hooks: unused,
    legacyRelease: {
        organization: undefined,
        store: unused,
        vault: unused,
        log: unused,
        releases: { releases: unused, clock: unused, ids: unused }
    },
    links: { store: unused, tokens: unused },
    invitations: { tokens: unused, clock: unused },
    audit: { store: unused, clock: unused },
    // It opens no stream here: an answer that does not end could not be held to its description.
    live: { hub: { open: () => 'deaf', close: nothing } },
    tokens: {
        ports: unused,
        projects: unused,
        releases: unused,
        onEvent: nothing,
        onReleaseEvent: nothing,
        announceLimit: unlimited
    }
}

const options = { version: '1.0.0', baseUrl: 'https://grant.example', identity }
/** What main.ts mounts in a process that serves the API. */
const production = createApp({ ...options, runs: unused })
/** For the test of what mounting the run callbacks adds. */
const withoutCallbacks = createApp(options)
const all: Required<AppOptions> = {
    ...options,
    log: unused,
    requestIds: unused,
    runs: unused,
    clock: unused
}
const everything = createApp(all)

/**
 * Left out on purpose: the probes, Better Auth's own routes, `/hooks`, which only a chat platform calls, and
 * the page that shows the document, which is for people to read.
 */
const LEFT_OUT = new Set(['GET /healthz', 'GET /readyz', 'GET /api/auth/*', 'POST /api/auth/*'])
LEFT_OUT.add('POST /hooks/:connectionId')
LEFT_OUT.add('GET /api/docs').add('GET /api/docs/').add('GET /api/docs/style.css')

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
        const wrong = [...routesOf(everything)].flatMap(([at, handlers]) => {
            if (!handlers.some((handler) => describedBy(handler))) return [`${at} has no description`]
            if (handlers.every((handler) => describedBy(handler))) return [`${at} is described, not answered`]
            return []
        })

        expect(wrong).toEqual([])
    })

    it('has no description that no route carries', async () => {
        const carried = new Set(everything.routes.map(({ handler }) => describedBy(handler)?.doc))
        const files = readdirSync(new URL('.', import.meta.url)).filter((file) => file.endsWith('.docs.ts'))

        expect(files).not.toEqual([])

        for (const file of files) {
            const docs = await import(`./${file.slice(0, -'.docs.ts'.length)}.docs.ts`)

            for (const [name, doc] of Object.entries(docs)) {
                // A docs file also exports the shapes of its answers, and what several of them share.
                if (!(typeof doc === 'object' && doc && 'caller' in doc)) continue
                expect(carried.has(doc as RouteDoc), `${file} exports ${name}`).toBe(true)
            }
        }
    })
})

/** A credential of each kind, good for the fakes below and as no other kind. */
const CI_TOKEN = 'grant_ci_good'
const RUN_TOKEN = 'grant_run_good'
const SETUP_TOKEN = 'grant_setup_good'
const COOKIE = '__Host-grant_session=p1'
const CREDENTIALS: Record<string, Record<string, string>> = {
    '': {},
    session: { cookie: COOKIE },
    ciToken: { authorization: `Bearer ${CI_TOKEN}` },
    runToken: { authorization: `Bearer ${RUN_TOKEN}` },
    setupToken: { authorization: `Bearer ${SETUP_TOKEN}` },
    'setupToken session': { cookie: COOKIE, authorization: `Bearer ${SETUP_TOKEN}` }
}

/**
 * Every route, with ports that know each credential. What a route asks for after it is let in fails. Each
 * refusal is held to the route's description.
 */
function verifyingApp() {
    const clock = { now: () => new Date() }
    const later = new Date(Date.now() + 3_600_000)
    const person = { id: 'p1', active: 'o1', roles: { o1: 'owner' } }
    const ciToken = { id: 't1', kind: 'ci', projectId: 'x', revokedAt: null, expiresAt: later, scopes: [] }

    const app = createApp({
        ...all,
        log: { error: nothing },
        requestIds: { next: () => 'r' },
        clock,
        runs: {
            results: {
                getRunDetail: async () => ({
                    id: 'x',
                    orgId: 'o1',
                    callbackTokenHash: 'run',
                    callbackTokenExpiresAt: later
                })
            },
            tokens: { verify: async (token: string) => token === RUN_TOKEN },
            clock: { now: async () => new Date() },
            onResultIssue: nothing
        } as never,
        identity: {
            ...identity,
            auth: fakeAuth(new Map([[person.id, person]])),
            setup: {
                setup: {
                    getSetupState: async () => ({
                        completed: false,
                        tokens: [{ hash: 'setup', expiresAt: later }]
                    })
                },
                tokens: { verify: async (token: string) => token === SETUP_TOKEN },
                clock
            } as never,
            tokens: {
                ...identity.tokens,
                ports: {
                    apiTokens: {
                        findApiTokenByHash: async (hash: string) => (hash === CI_TOKEN ? ciToken : undefined),
                        touchApiToken: nothing
                    },
                    tokens: {
                        kindOf: (token: string) => (token.startsWith('grant_ci_') ? 'ci' : null),
                        hash: async (token: string) => token
                    },
                    clock
                } as never
            }
        }
    })

    return described(app)
}

describe('who the document says may call', () => {
    const app = verifyingApp()
    const send = (at: string, headers: Record<string, string>) => {
        const [method = '', path = ''] = at.split(' ')

        return app.request(`https://grant.example${path.replace(/\{\w+\}/g, 'x')}`, {
            method,
            headers: { origin: 'https://grant.example', ...headers }
        })
    }

    it('lets past its 401 exactly the credentials each route names', async () => {
        const wrong: string[] = []
        const operations = operationsOf(await documentOf(app))

        for (const { at, operation } of operations) {
            for (const [held, headers] of Object.entries(CREDENTIALS)) {
                // Each entry of `security` is enough on its own, and needs all it names.
                const named =
                    operation.security.length === 0 ||
                    operation.security.some((needs: object) =>
                        Object.keys(needs).every((kind) => held.split(' ').includes(kind))
                    )
                const { status } = await send(at, headers)

                if (named === (status === 401)) wrong.push(`${at} with [${held}] answered ${status}`)
            }
        }

        expect(operations.length).toBeGreaterThan(0)
        expect(wrong).toEqual([])
    })

    it('refuses a change sent with a session cookie from another site, on every route that changes', async () => {
        // Of the API: the check is mounted on /api/v1, and a route outside it reads no cookie.
        const changes = operationsOf(await documentOf(app)).filter(
            ({ at, path }) => !at.startsWith('GET ') && path.startsWith('/api/v1/')
        )
        const headers = { cookie: COOKIE, origin: 'https://elsewhere.example' }

        expect(changes.length).toBeGreaterThan(0)

        // The app holds each refusal to its route's description, so an unlisted one throws.
        for (const { at } of changes) expect((await send(at, headers)).status, at).toBe(403)
    })

    it('checks X-Grant-Organization on exactly the routes that say they take it', async () => {
        const wrong: string[] = []

        for (const { at, operation } of operationsOf(await documentOf(app))) {
            const takes = operation.parameters.some(({ name }: any) => name === 'x-grant-organization')
            const response = await send(at, { cookie: COOKIE, 'x-grant-organization': 'another' })
            const checks =
                response.status === 409 &&
                ((await response.json()) as any).code === 'auth.organization_changed'

            if (takes !== checks) wrong.push(`${at} answered ${response.status}`)
        }

        expect(wrong).toEqual([])
    })
})

describe('the codes the document lists', () => {
    const listed = new Set(
        [...routesOf(everything)].flatMap(([at, handlers]) => {
            const [method = ''] = at.split(' ')
            const docs = handlers.flatMap((handler) => describedBy(handler) ?? [])

            return Object.values(errorsOf(method, docs)).flat()
        })
    )
    const here = new URL('.', import.meta.url)
    /** The text of each file the server answers from, by its path. */
    const written = new Map(
        [here, new URL('../../../packages/core/src/', import.meta.url)].flatMap((folder) =>
            readdirSync(folder)
                .filter(
                    (file) =>
                        /\.ts$/.test(file) &&
                        // `hooks.ts` answers a route that is left out above.
                        !/(^openapi|^api-docs|^hooks|\.(test|fixtures|docs))\.ts$/.test(file)
                )
                .map((file) => {
                    const url = new URL(file, folder)

                    return [url.pathname, readFileSync(url, 'utf8')] as const
                })
        )
    )
    const sources = [...written.values()].join('\n')

    it('are all written somewhere the server answers from', () => {
        expect([...listed].filter((code) => !sources.includes(`'${code}'`))).toEqual([])
    })

    it('leave out none that the server writes as a refusal', () => {
        // `code: '…'`, and the helpers that take the code in place. A code of a field has no dot.
        const refusals = [
            ...sources.matchAll(/(?:\bcode: |\bretry\(\s*c,\s*|\brefusal\(\s*(?:\d{3},\s*)?)'([a-z_.]+)'/g)
        ]
            .map(([, code = '']) => code)
            .filter((code) => code.includes('.') || code === 'not_found' || code === 'rate_limited')

        expect(refusals.length).toBeGreaterThan(100)
        expect([...new Set(refusals)].filter((code) => !listed.has(code))).toEqual([])
    })

    // A code that shared code writes can be listed anywhere: who reaches it is not read from the text.
    it('keep a code that only route modules write to the routes of one that writes it', async () => {
        const moduleOf = new Map<unknown, string>()

        for (const [path, text] of written) {
            if (!text.includes('describe(api.')) continue
            const docs = await import(`./${path.slice(here.pathname.length, -'.ts'.length)}.docs.ts`)

            for (const doc of Object.values(docs)) moduleOf.set(doc, path)
        }

        const modules = new Set(moduleOf.values())
        const wrong = [...routesOf(everything)].flatMap(([at, handlers]) => {
            const [method = ''] = at.split(' ')

            return handlers.flatMap((handler) => {
                const described = describedBy(handler)

                if (!described) return []

                return Object.values(errorsOf(method, [described]))
                    .flat()
                    .filter((code) => {
                        const writers = [...written].filter(([, text]) => text.includes(`'${code}'`))

                        return (
                            writers.every(([path]) => modules.has(path)) &&
                            !writers.some(([path]) => path === moduleOf.get(described.doc))
                        )
                    })
                    .map((code) => `${at} lists ${code}`)
            })
        })

        expect(modules.size).toBeGreaterThan(10)
        expect(wrong).toEqual([])
    })
})

describe('GET /api/v1/openapi.json', () => {
    it('answers anyone with a document of the routes this app mounts', async () => {
        const response = await production.request('/api/v1/openapi.json')
        const document = (await response.json()) as any
        const mounted = [...routesOf(production).keys()].map((at) => at.replace(/:(\w+)/g, '{$1}'))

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

        expect(takes('POST /api/v1/runs')).toEqual([
            'header Idempotency-Key!',
            'header X-Grant-Confirm',
            'header x-grant-organization',
            'header x-grant-viewer'
        ])
        expect(takes('POST /api/v1/projects/{project}/config/publish')).toContain('header If-Match!')
        expect(takes('GET /api/v1/projects')).toEqual(expect.arrayContaining(['query limit', 'query cursor']))
        expect(takes('GET /api/v1/projects/{project}/access/people')).toEqual([
            'path project!',
            'query email!',
            'header x-grant-organization',
            'header x-grant-viewer'
        ])
        // CI announces on this path and a signed-in person creates a release on it: both are described.
        expect(takes('POST /api/v1/projects/{project}/releases')).toEqual([
            'path project!',
            'header x-grant-organization',
            'header x-grant-viewer'
        ])

        const security = (at: string) => operation(document, at).security

        expect(security('GET /api/v1/meta')).toEqual([])
        expect(security('GET /api/v1/me')).toEqual([{ session: [] }])
        expect(security('POST /api/v1/projects/{project}/releases')).toEqual([
            { ciToken: [] },
            { session: [] }
        ])
        expect(security('POST /api/v1/setup')).toEqual([{ setupToken: [], session: [] }])

        const draft = operation(document, 'PUT /api/v1/projects/{project}/config/draft')

        expect(Object.keys(draft.responses).join(' ')).toBe(
            '200 201 400 401 403 404 409 412 413 422 428 503 default'
        )
        expect(draft.responses['428']).toEqual({
            description: 'Refused. `code`: `config.draft_conflict`.',
            headers: { ETag: { schema: { type: 'string' } } },
            content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } } }
        })
        expect(draft.responses['201'].headers).toHaveProperty('ETag')
        expect(draft.requestBody).toMatchObject({
            required: true,
            content: { 'application/json': { schema: { required: ['document'] } } }
        })
        expect(operation(document, 'DELETE /api/v1/tokens/{id}').responses['204']).toEqual({
            description: 'No content'
        })
    })

    it('leaves an answer open to fields it does not list, and a request body closed to them', async () => {
        const document = await documentOf(everything)
        const chooses = operation(document, 'POST /api/v1/me/active-org')
        const shape = (content: any) => content.content['application/json'].schema

        expect(shape(chooses.requestBody).additionalProperties).toBe(false)
        expect(shape(chooses.responses['200'])).toMatchObject({ required: ['activeOrganizationId'] })
        expect(
            JSON.stringify(operationsOf(document).map(({ operation }) => operation.responses))
        ).not.toContain('"additionalProperties":false')
    })

    it('adds the run callbacks once they are mounted', async () => {
        const [without, within] = [await documentOf(withoutCallbacks), await documentOf(everything)]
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
            runs: unused,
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

describe('the API page of every route', () => {
    type Shape = ApiDocument['components']['schemas'][string]

    /** Every schema the document holds, those within another included. */
    const schemasOf = ({ paths, components }: ApiDocument) => {
        const all = (shape: Shape | boolean | undefined): Shape[] =>
            typeof shape === 'object'
                ? [
                      shape,
                      ...[
                          ...Object.values(shape.properties ?? {}),
                          shape.items,
                          shape.additionalProperties,
                          shape.propertyNames,
                          ...(shape.anyOf ?? []),
                          ...(shape.oneOf ?? [])
                      ].flatMap(all)
                  ]
                : []
        const bodies = (content: Record<string, { schema: Shape }> = {}) =>
            Object.values(content).map((each) => each.schema)
        const operations = Object.values(paths).flatMap((methods) => Object.values(methods))

        return [
            ...Object.values(components.schemas),
            ...operations.flatMap(({ parameters, requestBody, responses }) => [
                ...parameters.map((each) => each.schema),
                ...bodies(requestBody?.content),
                ...Object.values(responses).flatMap((each) => bodies(each.content))
            ])
        ].flatMap(all)
    }

    it('reads every keyword the document puts in a schema', async () => {
        const used = new Set(schemasOf(await documentOf(everything)).flatMap(Object.keys))

        expect(used.size).toBeGreaterThan(15)
        expect([...used].filter((keyword) => !(keyword in KEYWORDS))).toEqual([])
    })

    it('shows every description of a value, the limits with a default, and whose each body is', async () => {
        const page = await (await everything.request('/api/docs')).text()
        const words = page
            .replace(/<[^>]+>/g, '')
            .replaceAll('&quot;', '"')
            .replaceAll('&#39;', "'")
            .replaceAll('&lt;', '<')
            .replaceAll('&gt;', '>')
            .replaceAll('&amp;', '&')
        const described = schemasOf(await documentOf(everything)).flatMap((each) => each.description ?? [])

        expect(described.length).toBeGreaterThan(20)
        for (const description of described) expect(words).toContain(description.replaceAll('`', ''))
        expect(words).toContain('integer, 1 to 200, 50 by default')
        expect(words).toContain('object, other fields allowed. With a CI token.')
        expect(words).toContain('object, no other fields. Signed in, by hand.')
        expect(page).not.toContain('<ul></ul>')
    })
})
