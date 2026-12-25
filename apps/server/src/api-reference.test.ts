// SPDX-License-Identifier: Apache-2.0
// The API reference page (.plan/09 D-09.8): that it shows what `openapi.json` says, needs nothing its policy
// keeps out, escapes every text, and is served where and to whom the document is.

import { describe, expect, it } from 'vitest'
import { type ApiDocument, referencePage } from './api-reference.ts'
import { createApp, probeApp } from './app.ts'

const unused = {} as never

/** An app with the organization's routes mounted: nothing here calls what stands behind them. */
const grant = () =>
    createApp({
        version: '1.2.3',
        baseUrl: 'https://grant.test',
        runs: unused,
        identity: {
            auth: unused,
            setup: { setup: unused, tokens: unused, clock: unused, ids: unused },
            providers: [],
            passkey: false,
            projects: { store: unused, clock: unused, ids: unused },
            connections: { store: unused, vault: unused, clock: unused, ids: unused }
        }
    })

const text = async (app: ReturnType<typeof grant>, path: string) => (await app.request(path)).text()

describe('GET /api/docs', () => {
    it('answers who is not signed in, cached as the document is, under a policy of its own', async () => {
        const app = grant()

        const page = await app.request('/api/docs')
        const document = await app.request('/api/v1/openapi.json')

        expect([page.status, page.headers.get('content-type')]).toEqual([200, 'text/html; charset=utf-8'])
        expect(page.headers.get('cache-control')).toBe(document.headers.get('cache-control'))
        expect(page.headers.get('content-security-policy')).toBe(
            "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
        )
    })

    it('shows the version, and every operation of the document with each code it refuses with', async () => {
        const app = grant()
        const document = JSON.parse(await text(app, '/api/v1/openapi.json')) as ApiDocument

        const page = await text(app, '/api/docs')

        const operations = Object.values(document.paths).flatMap((methods) => Object.values(methods))
        expect(operations.length).toBeGreaterThan(30)
        expect(page.match(/<details id="/g)).toHaveLength(operations.length)
        expect(page).toContain('<title>Grant API 1.2.3</title>')
        expect(page).toContain('Version 1.2.3.')

        for (const { operationId, responses } of operations) {
            const [, after = ''] = page.split(`<details id="${operationId}">`)
            const [block = ''] = after.split('</details>')
            const codes = Object.values(responses).flatMap(({ description = '' }) =>
                [...description.matchAll(/`([a-z_.]+)`/g)].map(([, code]) => code)
            )

            expect(block, operationId).not.toBe('')
            for (const code of codes) expect(block, operationId).toContain(`<code>${code}</code>`)
        }
    })

    it('links every group it lists, and every shared shape it names, to a heading', async () => {
        const page = await text(grant(), '/api/docs')
        const ids = new Set([...page.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id))
        const links = [...page.matchAll(/href="#([^"]+)"/g)].map(([, to]) => to)

        expect(links).toContain('group-connections')
        expect(links).toContain('group-config')
        expect(links).toContain('shape-Problem')
        expect(links.filter((to) => !ids.has(to))).toEqual([])
    })

    it('needs nothing but its stylesheet, which lights and darkens and shows where the focus is', async () => {
        const app = grant()

        const page = await text(app, '/api/docs')
        const style = await app.request('/api/docs/style.css')

        expect(page).not.toMatch(/<(script|style|img|iframe|object|form|base)\b|\s(style|on[a-z]+)=/i)
        expect([...page.matchAll(/<link [^>]*>/g)].map(([tag]) => tag)).toEqual([
            '<link rel="stylesheet" href="/api/docs/style.css">'
        ])
        expect([style.status, style.headers.get('content-type')]).toEqual([200, 'text/css; charset=utf-8'])
        const rules = await style.text()
        expect(rules).toContain('prefers-color-scheme: dark')
        expect(rules).toContain(':focus-visible')
        expect(rules).not.toContain('url(')
    })

    it('comes before the dashboard’s files, which are served after it', async () => {
        const app = grant()
        // As main.ts adds them.
        app.use('/*', async (c) => c.text('dashboard'))

        expect(await text(app, '/api/docs')).toContain('<h1>Grant API</h1>')
        expect(await text(app, '/api/docs/style.css')).toContain('color-scheme')
        expect(await text(app, '/projects')).toBe('dashboard')
        const slash = await app.request('/api/docs/')
        expect([slash.status, slash.headers.get('location')]).toEqual([301, '/api/docs'])
    })

    it('is off where the document is: a worker answers neither', async () => {
        const worker = probeApp()

        for (const path of ['/api/v1/openapi.json', '/api/docs', '/api/docs/', '/api/docs/style.css']) {
            expect((await worker.request(path)).status).toBe(404)
        }
    })
})

/** The page of a document whose one operation answers this shape. */
const answering = (schema: object, headers?: Record<string, unknown>) =>
    referencePage({
        info: { title: 'API', version: '1', description: '' },
        paths: {
            '/api/v1/things': {
                get: {
                    operationId: 'readThing',
                    summary: 'A thing.',
                    security: [],
                    parameters: [],
                    responses: {
                        200: { description: 'OK', headers, content: { 'application/json': { schema } } }
                    }
                }
            }
        },
        components: { schemas: {}, securitySchemes: {} }
    })

const object = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }

describe('the page made of a document', () => {
    it.each<[string, object, string]>([
        [
            'a range and a default',
            { type: 'integer', minimum: 1, maximum: 200, default: 50 },
            'integer, 1 to 200, 50 by default'
        ],
        ['one bound', { type: 'integer', minimum: 0 }, 'integer, at least 0'],
        [
            'a number’s own bound, not where safe integers end',
            { type: 'integer', minimum: -Number.MAX_SAFE_INTEGER, maximum: 9 },
            'integer, at most 9'
        ],
        [
            'a length and a pattern',
            { type: 'string', minLength: 1, maxLength: 40, pattern: '^[a-z]+$' },
            'string, 1 to 40 characters, matching ^[a-z]+$'
        ],
        ['an exact length', { type: 'string', minLength: 1, maxLength: 1 }, 'string, exactly 1 character'],
        [
            'a date-time, whose pattern only spells that out',
            { type: 'string', format: 'date-time', pattern: '^spelled$' },
            'string (date-time)'
        ],
        [
            'items counted, and narrowed each',
            { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', maxLength: 5 } },
            'array of string, 1 to 20 items · each item: string, at most 5 characters'
        ],
        [
            'the keys and values of a record',
            {
                type: 'object',
                propertyNames: { type: 'string', maxLength: 3 },
                additionalProperties: { type: 'integer', minimum: 1 }
            },
            'object · each key: string, at most 3 characters · each value: integer, at least 1'
        ],
        [
            'an object that takes no other fields',
            { ...object, additionalProperties: false },
            'object, no other fields · a string, required'
        ],
        [
            'one that allows others',
            { ...object, additionalProperties: {} },
            'object, other fields allowed · a string, required'
        ],
        [
            'fields, and others of one kind',
            { ...object, additionalProperties: { type: 'number' } },
            'object, other fields allowed · a string, required · each other value: number'
        ],
        [
            'no fields at all',
            { type: 'object', properties: {}, additionalProperties: false },
            'object, no fields'
        ]
    ])('says %s', (_, schema, words) => {
        const page = answering(schema)
        const [, after = ''] = page.split('<code>application/json</code>: ')
        const [shown = ''] = after.split('</dd>')

        expect(shown.replaceAll('<li>', ' · ').replace(/<[^>]+>/g, '')).toBe(words)
        expect(page).not.toContain('<ul></ul>')
    })

    it('names the headers of an answer apart from what it says', () => {
        expect(answering({ type: 'string' }, { ETag: {}, 'Retry-After': {} })).toContain(
            'OK<p>Headers: <code>ETag</code>, <code>Retry-After</code></p>'
        )
    })

    it('escapes every text of it, in an element and in an attribute', () => {
        const markup = '"><script>alert(1)</script><img src=x onerror=alert(2)>'
        const shape = {
            type: 'object',
            description: markup,
            properties: {
                [markup]: { enum: [markup], description: `\`${markup}\``, pattern: markup, default: markup },
                list: { type: 'array', items: { type: markup, description: markup } }
            },
            propertyNames: { enum: [markup] },
            additionalProperties: { const: markup }
        }
        const content = { [markup]: { schema: shape } }

        const page = referencePage({
            info: { title: markup, version: markup, description: markup },
            paths: {
                [`/api/v1/${markup}`]: {
                    get: {
                        operationId: markup,
                        summary: markup,
                        security: [{ [markup]: [] }],
                        parameters: [
                            { in: markup, name: markup, description: markup, schema: { type: markup } }
                        ],
                        requestBody: { required: true, content },
                        responses: { [markup]: { description: markup, headers: { [markup]: {} }, content } }
                    }
                }
            },
            components: {
                schemas: { [markup]: shape },
                securitySchemes: { [markup]: { name: markup, description: markup } }
            }
        })

        expect(page).not.toMatch(/<script|<img/)
        expect(page).not.toContain(markup)
        expect(page).toContain('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;')
    })
})
