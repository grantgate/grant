// SPDX-License-Identifier: Apache-2.0
// Holds what a route test sends and gets back against the route's description, so that the two cannot drift
// apart unnoticed. A request that does not fit throws, which fails the test that sent it.

import type { Env, Hono } from 'hono'
import { z } from 'zod'
import { type Described, describedBy, type Errors, type OwnRefusals } from './api-docs.ts'
import { type AppOptions, createApp } from './app.ts'
import { errorsOf } from './openapi.ts'

interface Operation {
    method: string
    path: RegExp
    parameters: number
    /** Two where two apps answer one path. */
    all: Described[]
}

function operationsOf(routes: Hono['routes']): Operation[] {
    const found = new Map<string, Operation>()

    for (const { method, path, handler } of routes) {
        const described = describedBy(handler)

        if (described) {
            const at = `${method} ${path}`
            const operation = found.get(at) ?? {
                method,
                path: new RegExp(`^${path.replaceAll('.', '\\.').replace(/:\w+/g, '[^/]+')}$`),
                parameters: path.split(':').length - 1,
                all: []
            }
            operation.all.push(described)
            found.set(at, operation)
        }
    }

    // A fixed path is matched before one with a parameter in its place, as the router does.
    return [...found.values()].sort((a, b) => a.parameters - b.parameters)
}

const fits = (shapes: z.ZodType[], value: unknown) => shapes.some((shape) => shape.safeParse(value).success)

/** Whether the parse put in a field the answer lacked: a default is no part of what was sent. */
const filledIn = (parsed: unknown, sent: unknown): boolean =>
    parsed !== null &&
    typeof parsed === 'object' &&
    Object.entries(parsed).some(([key, value]) => {
        const object = sent as Record<string, unknown>

        return value !== undefined && (!Object.hasOwn(object, key) || filledIn(value, object[key]))
    })

/** What is wrong with a body for every one of the shapes, or undefined when one takes it as it is. */
function misfit(shapes: z.ZodType[], body: unknown) {
    const results = shapes.map((shape) => shape.safeParse(body))

    if (results.some((result) => result.success && !filledIn(result.data, body))) return undefined

    return results
        .map((result) =>
            result.error ? z.prettifyError(result.error) : 'It lacks a field that is required.'
        )
        .join('\nor\n')
}

/**
 * The request, keeping what the route reads of its body. Nothing is read ahead of it: a route that checks
 * who asks before it reads must still be seen to.
 */
function recorded(request: Request) {
    const read: Uint8Array[] = []
    const source = request.body
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined

    async function next() {
        reader ??= source?.getReader()
        const chunk = await reader?.read()
        if (chunk?.value) read.push(chunk.value)

        return chunk?.value
    }

    const body =
        source &&
        new ReadableStream<Uint8Array>(
            {
                async pull(controller) {
                    const chunk = await next()

                    if (chunk) controller.enqueue(chunk)
                    else controller.close()
                },
                cancel: (reason) => (reader ? reader.cancel(reason) : source.cancel(reason))
            },
            { highWaterMark: 0 }
        )

    return {
        request: body ? new Request(request, { body, duplex: 'half' } as RequestInit) : request,
        /** Whether the route has read any of it. */
        wasRead: () => read.length > 0,
        /** All that was sent: the rest is read out once the route has answered. */
        async whole() {
            while (await next()) {}

            return Buffer.concat(read).toString('utf8')
        }
    }
}

/** What is wrong with the body of a request that succeeded. */
async function wrongSent(all: Described[], sent: ReturnType<typeof recorded>) {
    const accepted = all.flatMap(({ body }) => body ?? [])

    if (accepted.length === 0) {
        return sent.wasRead() ? 'a body the route read though none is described' : undefined
    }

    const text = await sent.whole()

    if (text === '') {
        const required = all.every(({ doc }) => !doc.bodyOptional)

        return required ? 'no request body, which its description requires' : undefined
    }

    if (!fits(accepted, JSON.parse(text))) return `a request body its description does not take: ${text}`
}

/** A header that must be there and is not, or an ETag or one of Grant's that no description names. */
function wrongHeaders(response: Response, required: string[], named = required) {
    const missing = required.find((name) => !response.headers.has(name))

    if (missing) return `no ${missing} header, which its description names`

    const extra = [...response.headers.keys()].find(
        (name) => (name === 'etag' || name.startsWith('x-grant-')) && !named.includes(name)
    )

    if (extra) return `an ${extra} header its description does not name`
}

const lower = (names: string[]) => names.map((name) => name.toLowerCase())

/** What is wrong with a success answer. */
async function wrongWith(all: Described[], response: Response) {
    const status = response.status as keyof Described['doc']['answers']
    const giving = all.filter(({ doc }) => status in doc.answers)

    if (giving.length === 0) return 'a status its description does not list'

    const wrong = wrongHeaders(response, lower(giving.flatMap(({ doc }) => doc.answerHeaders ?? [])))

    if (wrong) return wrong

    const text = await response.text()
    const shapes = giving.flatMap(({ doc }) => doc.answers[status] ?? [])

    if (shapes.length === 0) return text === '' ? undefined : `a body where none is described: ${text}`

    const type = response.headers.get('content-type')?.split(';')[0]

    if (!giving.some(({ doc }) => (doc.contentType ?? 'application/json') === type)) {
        return `the content type ${type}`
    }

    const why = misfit(shapes, JSON.parse(text))

    if (why) return `a body its description does not fit:\n${why}\n${text}`
}

/** What is wrong with a refusal of a route that words its own. */
async function wrongOwnRefusal({ body, statuses, retryAfter = [] }: OwnRefusals, response: Response) {
    if (!(response.status in statuses)) return 'a status its description does not list'

    if (retryAfter.includes(response.status) !== response.headers.has('retry-after')) {
        return 'a Retry-After header where its description says otherwise, or none where it says one'
    }

    const why = misfit([body], await response.json())

    if (why) return `a body its description does not fit:\n${why}`
}

/** What is wrong with a refusal. */
async function wrongRefusal(method: string, all: Described[], response: Response) {
    const own = all[0]?.doc.ownRefusals

    if (own) return wrongOwnRefusal(own, response)

    const type = response.headers.get('content-type')

    if (!type?.startsWith('application/problem+json')) return `an error that is not problem details: ${type}`

    const { code } = (await response.json()) as { code?: string }

    // Anything can fail on the server, which the default response covers.
    if (response.status === 500 && code === 'internal') return undefined

    const listed = errorsOf(method, all)[response.status as keyof Errors]

    if (!code || !listed?.includes(code)) return `the code ${code}, which its description does not list`

    const named = all
        .flatMap(({ doc }) => doc.refusalHeaders ?? [])
        .filter((header) => header.status === response.status && header.code === code)

    return wrongHeaders(
        response,
        lower(named.filter((header) => !header.sometimes).map(({ name }) => name)),
        lower(named.map(({ name }) => name))
    )
}

const SESSION_COOKIE = /(?:^|;)\s*(?:__Host-)?grant_session=/

/**
 * Where a session and a token answer one path, a run's finish and announcing a release, the description for who
 * asked, told apart as the routes do: without a session cookie, a token is the machine's. A request with no
 * credential at all is a person's to finish a run, and CI's to announce.
 */
function answering(all: Described[], { headers }: Request) {
    if (all.length === 1) return all

    const byToken = (caller: string) => caller === 'runToken' || caller === 'ciToken'
    const machine =
        !SESSION_COOKIE.test(headers.get('cookie') ?? '') &&
        (headers.has('authorization') || all.some(({ doc }) => doc.caller === 'ciToken'))

    return all.filter(({ doc }) => byToken(doc.caller) === machine)
}

/** The app, with every request to a described route held to its description. */
export function described<E extends Env>(app: Hono<E>): Hono<E> {
    const operations = operationsOf(app.routes)
    const answer = app.fetch

    app.fetch = async (request, ...rest) => {
        const { pathname } = new URL(request.url)
        const operation = operations.find(
            (each) => each.method === request.method && each.path.test(pathname)
        )

        if (!operation) return answer(request, ...rest)

        const all = answering(operation.all, request)
        const sent = recorded(request)
        const response = await answer(sent.request, ...rest)
        // A route that words its own refusals may refuse with 200: what was sent for one need not fit.
        const declined =
            all[0]?.doc.ownRefusals &&
            response.status === 200 &&
            ((await response.clone().json()) as { ok?: unknown }).ok === false
        const wrong =
            response.status >= 400
                ? await wrongRefusal(request.method, all, response.clone())
                : ((declined ? undefined : await wrongSent(all, sent)) ??
                  (await wrongWith(all, response.clone())))

        if (wrong) throw new Error(`${request.method} ${pathname} answered ${response.status} with ${wrong}`)

        return response
    }

    return app
}

/** `createApp` as the route tests use it. */
export const createDescribedApp = (options: AppOptions) => described(createApp(options))
