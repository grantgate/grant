// SPDX-License-Identifier: Apache-2.0
// The OpenAPI 3.1 document of the routes an app mounts (.plan/09 D-09.8). It is made of the routes, their
// descriptions, the version and the session cookie's name: nothing of a request, a setting or a stored row.

import type { Hono } from 'hono'
import { z } from 'zod'
import {
    type Caller,
    type Described,
    describedBy,
    type Errors,
    merged,
    type OwnRefusals,
    type Parameter,
    VIEWER_PARAMETER
} from './api-docs.ts'
import { ORGANIZATION_HEADER } from './org-access.ts'
import { words } from './words.docs.ts'

const SECURITY: Record<Caller, Record<string, string[]>[]> = {
    anyone: [],
    session: [{ session: [] }],
    member: [{ session: [] }],
    ciToken: [{ ciToken: [] }],
    runToken: [{ runToken: [] }],
    setup: [{ setupToken: [] }],
    setupSignedIn: [{ setupToken: [], session: [] }],
    sharedSecret: []
}

const SETUP_REFUSALS: Errors = {
    401: ['setup.invalid_token'],
    404: ['setup.completed'],
    429: ['rate_limited']
}

/** What a caller is refused with for who they are, before the route looks at what was asked. */
const REFUSALS: Record<Caller, Errors> = {
    anyone: {},
    session: { 401: ['auth.unauthenticated'] },
    member: {
        401: ['auth.unauthenticated'],
        403: ['auth.no_organization'],
        409: ['auth.organization_changed', 'auth.session_changed']
    },
    ciToken: { 401: ['auth.unauthenticated'], 403: ['auth.forbidden'], 404: ['not_found'] },
    runToken: { 401: ['auth.unauthenticated'] },
    setup: SETUP_REFUSALS,
    setupSignedIn: merged(SETUP_REFUSALS, { 401: ['auth.unauthenticated'] }),
    sharedSecret: {}
}

const UNSAFE = new Set(['post', 'put', 'patch', 'delete'])

/**
 * Every refusal of a method of a path: what follows from its callers, its body and its paging, and what its
 * descriptions add. `500 internal` can answer any request, and is left to the default response.
 */
export function errorsOf(method: string, all: Described[]): Errors {
    return merged(
        ...all.flatMap(({ doc, body }): Errors[] =>
            // Refusals of its own carry no code. Such a route is outside /api/v1 and reads no cookie.
            doc.ownRefusals
                ? []
                : [
                      REFUSALS[doc.caller],
                      // A change sent with the session cookie from another site, whoever the route answers
                      // (app.ts).
                      UNSAFE.has(method.toLowerCase()) ? { 403: ['auth.forbidden'] } : {},
                      body ? { 413: ['request.too_large'], 422: ['validation.failed'] } : {},
                      doc.query?.some(({ name }) => name === 'cursor') ? { 422: ['validation.failed'] } : {},
                      doc.errors ?? {}
                  ]
        )
    )
}

const headersNamed = (names: string[]) =>
    names.length > 0 && {
        headers: Object.fromEntries(names.map((name) => [name, { schema: TEXT }]))
    }

const refusal = (codes: readonly string[], headers: string[]) => ({
    description: `Refused. \`code\`: ${codes.map((code) => `\`${code}\``).join(', ')}.`,
    ...headersNamed(headers),
    content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } } }
})

/** What a signed-in caller may send with any request made in their organization. */
const MEMBER_HEADERS: Parameter[] = [
    {
        name: ORGANIZATION_HEADER,
        description: 'The id of the organization the request is meant for; refused when it is not that one.'
    },
    VIEWER_PARAMETER
]

const PATH_PARAMETERS: Record<string, string> = {
    project: 'The id or slug of a project.',
    revisionId: 'The id of a configuration revision.',
    userId: 'The id of a person.',
    releaseId: 'The id of a release.',
    actionId: 'The id of an action in the project configuration.',
    channel: 'The id of a channel in the project configuration.',
    connectionId: 'The id of a connection of the organization.',
    name: 'The name of a secret, such as API_TOKEN.',
    runId: 'The id of a run.',
    template: 'The id of a template Grant ships with.',
    token: 'What the link in a chat card ends with.',
    number: 'The number of a run in its project.',
    resource:
        'The list to read: of a GitHub connection, repos, workflows, branches, tags or workflow_inputs.',
    id: 'The id of what the path names.'
}

const STATUS: Record<string, string> = { 200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No content' }

const TEXT = { type: 'string' }

const PROBLEM = {
    type: 'object',
    description: 'RFC 9457 problem details. code says which error it is; more fields may come with it.',
    required: ['type', 'title', 'status', 'detail', 'instance', 'code'],
    properties: {
        type: { type: 'string', format: 'uri' },
        title: TEXT,
        status: { type: 'integer' },
        detail: TEXT,
        instance: TEXT,
        code: TEXT,
        hint: TEXT,
        words: { $ref: '#/components/schemas/Words' },
        errors: { type: 'array', items: { type: 'object' }, description: 'What is wrong, one by one.' }
    }
}

/** Definitions a schema brings are kept by the document in one place, so what refers to them says so. */
const referred = <T>(node: T): T =>
    JSON.parse(JSON.stringify(node).replaceAll('"$ref":"#/$defs/', '"$ref":"#/components/schemas/'))

/** A request body is `input`, what a default fills may be left out; an answer is `output`, filled in. */
function jsonSchema(schema: z.ZodType, io: 'input' | 'output', shared: Record<string, unknown>) {
    // A custom check has no shape of its own to show.
    const { $schema: _, $defs = {}, ...shape } = z.toJSONSchema(schema, { io, unrepresentable: 'any' })

    // A schema that holds itself, such as a field's value, comes as a definition with its own name.
    for (const [name, definition] of Object.entries($defs)) shared[name] = referred(definition)

    return referred(shape)
}

/** An answer's shape is strict so that the tests see a field added; a client reads on past one. */
function open(node: unknown): unknown {
    if (Array.isArray(node)) return node.map(open)
    if (!node || typeof node !== 'object') return node

    return Object.fromEntries(
        Object.entries(node).flatMap(([key, value]) =>
            key === 'additionalProperties' && value === false ? [] : [[key, open(value)]]
        )
    )
}

const unique = <T>(items: T[]) => [...new Map(items.map((item) => [JSON.stringify(item), item])).values()]

const either = (schemas: object[]) => (schemas.length === 1 ? schemas[0] : { anyOf: schemas })

const parameter = (place: 'path' | 'query' | 'header', { schema = TEXT, ...named }: Parameter) => ({
    in: place,
    ...named,
    schema
})

const ownRefusals = ({ body, statuses, retryAfter = [] }: OwnRefusals, shared: Record<string, unknown>) => {
    const content = { 'application/json': { schema: open(jsonSchema(body, 'output', shared)) } }

    return Object.fromEntries(
        Object.entries(statuses).map(([status, description]) => [
            status,
            {
                description,
                ...headersNamed(retryAfter.includes(Number(status)) ? ['Retry-After'] : []),
                content
            }
        ])
    )
}

/** A method of a path. A path two apps answer, a run's finish, has a description from each. */
function operation(method: string, path: string, all: Described[], shared: Record<string, unknown>) {
    const [{ doc }] = all as [Described]
    const docs = all.map((each) => each.doc)
    const bodies = unique(all.flatMap(({ body }) => (body ? [jsonSchema(body, 'input', shared)] : [])))
    const statuses = unique(docs.flatMap((each) => Object.keys(each.answers))).sort()

    const answer = (status: string) => {
        const giving = docs.filter((each) => status in each.answers)
        const schemas = unique(
            giving.flatMap((each) => {
                const schema = each.answers[Number(status) as keyof typeof each.answers]

                return schema ? [open(jsonSchema(schema, 'output', shared)) as object] : []
            })
        )
        const headers = unique(giving.flatMap((each) => each.answerHeaders ?? []))

        return {
            description: STATUS[status] as string,
            ...headersNamed(headers),
            ...(schemas.length > 0 && {
                content: { [doc.contentType ?? 'application/json']: { schema: either(schemas) } }
            })
        }
    }

    return {
        operationId: doc.id,
        summary: unique(docs.map((each) => each.summary)).join(' '),
        security: unique(docs.flatMap((each) => SECURITY[each.caller])),
        parameters: unique([
            ...[...path.matchAll(/:(\w+)/g)].map(([, name = '']) =>
                parameter('path', { name, description: PATH_PARAMETERS[name] as string, required: true })
            ),
            ...docs.flatMap((each) => (each.query ?? []).map((query) => parameter('query', query))),
            ...docs.flatMap((each) =>
                [...(each.headers ?? []), ...(each.caller === 'member' ? MEMBER_HEADERS : [])].map((header) =>
                    parameter('header', header)
                )
            )
        ]),
        ...(bodies.length > 0 && {
            requestBody: {
                required: docs.every((each) => !each.bodyOptional),
                content: { 'application/json': { schema: either(bodies) } }
            }
        }),
        responses: {
            ...Object.fromEntries(statuses.map((status) => [status, answer(status)])),
            ...(doc.ownRefusals
                ? ownRefusals(doc.ownRefusals, shared)
                : {
                      ...Object.fromEntries(
                          Object.entries(errorsOf(method, all)).map(([status, codes]) => [
                              status,
                              refusal(
                                  codes,
                                  unique(
                                      docs
                                          .flatMap((each) => each.refusalHeaders ?? [])
                                          .filter((header) => String(header.status) === status)
                                          .map((header) => header.name)
                                  )
                              )
                          ])
                      ),
                      default: { $ref: '#/components/responses/Problem' }
                  })
        }
    }
}

export function openapiDocument(routes: Hono['routes'], version: string, sessionCookie: string) {
    const found: Record<string, Record<string, Described[]>> = {}

    for (const { method, path, handler } of routes) {
        const described = describedBy(handler)

        if (described) {
            const template = found[path] ?? {}
            const verb = method.toLowerCase()
            found[path] = template
            template[verb] = [...(template[verb] ?? []), described]
        }
    }

    // Filled as the operations are read, which the paths below do before the components are.
    const shared: Record<string, unknown> = { Problem: PROBLEM }
    // Problem names it, so it is there whichever routes are.
    jsonSchema(z.object({ words }), 'output', shared)

    return {
        openapi: '3.1.0',
        info: {
            title: 'Grant API',
            version,
            license: { name: 'Apache-2.0', identifier: 'Apache-2.0' },
            description:
                'Every error is answered as RFC 9457 problem details (application/problem+json). Each operation lists the statuses it refuses with and the codes under each; a later version may add codes, and any request can be answered 500 with the code `internal`.'
        },
        servers: [{ url: '/' }],
        paths: Object.fromEntries(
            Object.entries(found).map(([path, methods]) => [
                path.replace(/:(\w+)/g, '{$1}'),
                Object.fromEntries(
                    Object.entries(methods).map(([method, all]) => [
                        method,
                        operation(method, path, all, shared)
                    ])
                )
            ])
        ),
        components: {
            // As an answer's own shapes are: a client reads on past a field added.
            schemas: { ...shared, Words: open(shared.Words) },
            responses: {
                Problem: {
                    description: 'The request was not carried out.',
                    content: {
                        'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } }
                    }
                }
            },
            securitySchemes: {
                session: {
                    type: 'apiKey',
                    in: 'cookie',
                    name: sessionCookie,
                    description:
                        'The cookie signing in gives. A request that changes anything must also send an Origin header equal to the address of the instance.'
                },
                ciToken: { type: 'http', scheme: 'bearer', description: 'A project CI token, grant_ci_…' },
                runToken: {
                    type: 'http',
                    scheme: 'bearer',
                    description: 'The token of one run, grant_run_…'
                },
                setupToken: {
                    type: 'http',
                    scheme: 'bearer',
                    description: 'The setup token of a new instance.'
                }
            }
        }
    }
}
