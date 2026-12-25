// SPDX-License-Identifier: Apache-2.0
// The OpenAPI document as a page to read, at `/api/docs` (.plan/09 D-09.8). It has no script and no inline
// style, so its policy lets in nothing but its own stylesheet. Every text of the document goes through `html`,
// which escapes it.

import type { Hono } from 'hono'
import { html } from 'hono/html'

/** What the page reads of a JSON Schema. */
interface Shape {
    $ref?: string
    type?: string | string[]
    format?: string
    enum?: unknown[]
    const?: unknown
    description?: string
    properties?: Record<string, Shape>
    required?: string[]
    items?: Shape
    additionalProperties?: Shape | boolean
    anyOf?: Shape[]
    oneOf?: Shape[]
    propertyNames?: Shape
    minimum?: number
    maximum?: number
    minLength?: number
    maxLength?: number
    minItems?: number
    maxItems?: number
    pattern?: string
    default?: unknown
}

/**
 * Every keyword of a schema that the page reads. A test holds the document to these, so that none it starts to
 * use is left out without anyone seeing.
 */
export const KEYWORDS: Record<keyof Shape, true> = {
    $ref: true,
    type: true,
    format: true,
    enum: true,
    const: true,
    description: true,
    properties: true,
    required: true,
    items: true,
    additionalProperties: true,
    anyOf: true,
    oneOf: true,
    propertyNames: true,
    minimum: true,
    maximum: true,
    minLength: true,
    maxLength: true,
    minItems: true,
    maxItems: true,
    pattern: true,
    default: true
}

type Content = Record<string, { schema: Shape }>

interface Answer {
    $ref?: string
    description?: string
    headers?: Record<string, unknown>
    content?: Content
}

interface Operation {
    operationId: string
    summary: string
    security: Record<string, unknown>[]
    parameters: { in: string; name: string; description?: string; required?: boolean; schema: Shape }[]
    requestBody?: { required: boolean; content: Content }
    responses: Record<string, Answer>
}

/** What the page reads of the OpenAPI document. */
export interface ApiDocument {
    info: { title: string; version: string; description: string }
    paths: Record<string, Record<string, Operation>>
    components: {
        schemas: Record<string, Shape>
        securitySchemes: Record<string, { name?: string; description: string }>
    }
}

type Html = ReturnType<typeof html>

const code = (text: string) => html`<code>${text}</code>`

/** A text of the document, whose only markup is `code`. */
const prose = (text = '') => text.split('`').map((part, at) => (at % 2 ? code(part) : part))

/** What kind of value a shape takes, in a few words. */
function kind(shape: Shape): Html {
    if (shape.$ref) {
        const name = shape.$ref.slice(shape.$ref.lastIndexOf('/') + 1)

        return html`<a href="#shape-${name}">${name}</a>`
    }

    if (shape.const !== undefined) return code(JSON.stringify(shape.const))

    if (shape.enum) {
        return html`one of ${shape.enum.map((value, at) => html`${at > 0 && ', '}${code(JSON.stringify(value))}`)}`
    }

    if (shape.anyOf ?? shape.oneOf) return html`one of these`
    if (shape.type === 'array') return html`array of ${shape.items ? kind(shape.items) : 'anything'}`

    return html`${[shape.type ?? 'anything'].flat().join(' or ')}${shape.format && ` (${shape.format})`}`
}

/** `1 to 200`, `at least 1`, `at most 200` or `exactly 3`, of what is counted. */
function range(min: number | undefined, max: number | undefined, unit?: string) {
    const units = (count: number) => (unit ? ` ${unit}${count === 1 ? '' : 's'}` : '')

    if (min === undefined) return max === undefined ? undefined : `at most ${max}${units(max)}`
    if (max === undefined) return `at least ${min}${units(min)}`

    return min === max ? `exactly ${min}${units(min)}` : `${min} to ${max}${units(max)}`
}

/** A bound of a number, but for where the safe integers end: every whole number is held to that. */
const bound = (value: number | undefined) =>
    value !== undefined && Math.abs(value) === Number.MAX_SAFE_INTEGER ? undefined : value

/** What narrows a value beyond its kind, each in a few words. */
function notes(shape: Shape) {
    const { minimum, maximum, minLength, maxLength, minItems, maxItems, pattern, format } = shape
    const fields = Object.keys(shape.properties ?? {}).length > 0
    const other = shape.additionalProperties

    return [
        range(bound(minimum), bound(maximum)),
        // At least none is no limit.
        range(minLength || undefined, maxLength, 'character'),
        range(minItems || undefined, maxItems, 'item'),
        // A date-time's pattern only spells out its format, in hundreds of characters.
        pattern !== undefined && format !== 'date-time' && html`matching ${code(pattern)}`,
        shape.default !== undefined && html`${code(JSON.stringify(shape.default))} by default`,
        other === false && (fields ? 'no other fields' : 'no fields'),
        other !== false && other !== undefined && fields && 'other fields allowed'
    ].filter((note) => note !== undefined && note !== false)
}

/** A value in a line: its kind, what narrows it and what the document says of it. */
const said = (shape: Shape, required?: boolean) =>
    html`${kind(shape)}${notes(shape).map((note) => html`, ${note}`)}${required && ', required'}${
        shape.description && html`. ${prose(shape.description)}`
    }`

/** Whether a line says more of a value than its kind does. */
const more = (shape: Shape) => notes(shape).length > 0 || Boolean(shape.description)

/** What a value holds, as a list: an object's fields, or each thing it may be. */
function within(shape: Shape): Html | undefined {
    const choices = shape.anyOf ?? shape.oneOf

    if (choices) return html`<ul>${choices.map((each) => html`<li>${said(each)}${within(each)}</li>`)}</ul>`

    const { items, propertyNames: keys, additionalProperties: other } = shape

    // "array of string" has said it all, where the items are no more than that.
    if (items) {
        return more(items) ? html`<ul><li>each item: ${said(items)}${within(items)}</li></ul>` : within(items)
    }

    const required = new Set(shape.required)
    const lines = Object.entries(shape.properties ?? {}).map(
        ([name, field]) => html`<li>${code(name)} ${said(field, required.has(name))}${within(field)}</li>`
    )
    const fields = lines.length > 0

    // That a key is a string goes without saying.
    if (keys && (more(keys) || keys.enum)) lines.push(html`<li>each key: ${said(keys)}</li>`)

    // With fields of its own, only what the other ones must be is news: that there may be some is said above.
    if (typeof other === 'object' && (!fields || Object.keys(other).length > 0)) {
        lines.push(html`<li>each ${fields && 'other '}value: ${said(other)}${within(other)}</li>`)
    }

    return lines.length > 0 ? html`<ul>${lines}</ul>` : undefined
}

const bodies = (content: Content) =>
    Object.entries(content).map(
        ([type, { schema }]) => html`<p>${code(type)}: ${said(schema)}</p>${within(schema)}`
    )

function answered({ $ref, description, headers, content }: Answer): Html {
    if ($ref) return html`Any other refusal, as a <a href="#shape-Problem">Problem</a>.`

    const named = Object.keys(headers ?? {})

    // A refusal's codes are in its description, and every Problem is shaped alike.
    return html`${prose(description)}${
        named.length > 0 &&
        html`<p>Headers: ${named.map((name, at) => html`${at > 0 && ', '}${code(name)}`)}</p>`
    }${content && !content['application/problem+json'] && bodies(content)}`
}

function block(method: string, path: string, operation: Operation): Html {
    const { operationId, summary, security, parameters, requestBody, responses } = operation
    const signIn = security.map((each) => Object.keys(each).join(' and ')).join(', or ')

    return html`<details id="${operationId}">
<summary><strong>${method.toUpperCase()}</strong> ${code(path)} ${prose(summary)}</summary>
<p>Sign-in: ${signIn || 'no cookie or token header'}.</p>
${
    parameters.length > 0 &&
    html`<h3>Parameters</h3><ul>${parameters.map(
        (each) =>
            html`<li>${code(each.name)} in the ${each.in}, ${said(each.schema, each.required)}${
                each.description && html`. ${prose(each.description)}`
            }${within(each.schema)}</li>`
    )}</ul>`
}
${
    requestBody &&
    html`<h3>Request body${!requestBody.required && ', may be left out'}</h3>${bodies(requestBody.content)}`
}
<h3>Answers</h3>
<dl>${Object.entries(responses).map(
        ([status, answer]) => html`<dt>${status}</dt><dd>${answered(answer)}</dd>`
    )}</dl>
</details>`
}

/** The heading a path is listed under: what it is about. A project has many paths, so they are told apart. */
function groupOf(path: string) {
    const [first = '', second, third] = path.replace(/^\/(api\/v1\/)?/, '').split('/')

    return first === 'projects' && second?.startsWith('{') && third ? third : first
}

export function referencePage({ info, paths, components }: ApiDocument): string {
    const groups = new Map<string, Html[]>()

    for (const [path, methods] of Object.entries(paths)) {
        const blocks = groups.get(groupOf(path)) ?? []
        groups.set(groupOf(path), blocks)

        for (const [method, operation] of Object.entries(methods)) {
            blocks.push(block(method, path, operation))
        }
    }

    // Nothing here is a promise, so the template is text already.
    return String(html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${info.title} ${info.version}</title>
<link rel="stylesheet" href="/api/docs/style.css">
</head>
<body>
<header>
<h1>${info.title}</h1>
<p>Version ${info.version}. Made from <a href="/api/v1/openapi.json">the OpenAPI document</a>.</p>
<p>${prose(info.description)}</p>
</header>
<nav aria-labelledby="contents">
<h2 id="contents">Contents</h2>
<ul>${[...groups.keys()].map((name) => html`<li><a href="#group-${name}">${name}</a></li>`)}
<li><a href="#signing-in">Signing in</a></li>
<li><a href="#shapes">Shared shapes</a></li></ul>
</nav>
<main>
${[...groups].map(
    ([name, blocks]) =>
        html`<section aria-labelledby="group-${name}"><h2 id="group-${name}">${name}</h2>${blocks}</section>`
)}
<section aria-labelledby="signing-in">
<h2 id="signing-in">Signing in</h2>
<dl>${Object.entries(components.securitySchemes).map(
        ([scheme, { name, description }]) =>
            html`<dt>${code(scheme)}</dt><dd>${
                name ? html`Cookie ${code(name)}.` : html`Header ${code('Authorization: Bearer')}.`
            } ${prose(description)}</dd>`
    )}</dl>
</section>
<section aria-labelledby="shapes">
<h2 id="shapes">Shared shapes</h2>
${Object.entries(components.schemas).map(
    ([name, shape]) => html`<h3 id="shape-${name}">${name}</h3><p>${said(shape)}</p>${within(shape)}`
)}
</section>
</main>
</body>
</html>
`)
}

const STYLE = `:root { color-scheme: light dark; --text: #1b1b1b; --back: #fff; --line: #c6c6c6; --code: #f0f0f0; --link: #0b57d0; }
@media (prefers-color-scheme: dark) {
    :root { --text: #e6e6e6; --back: #121212; --line: #4a4a4a; --code: #242424; --link: #9cc0ff; }
}
body { margin: 0 auto; max-width: 60rem; padding: 1rem; font: 1rem/1.5 system-ui, sans-serif; color: var(--text); background: var(--back); overflow-wrap: anywhere; }
a { color: var(--link); }
:focus-visible { outline: 3px solid var(--link); outline-offset: 2px; }
code { font-family: ui-monospace, monospace; font-size: 0.95em; background: var(--code); border-radius: 3px; padding: 0 0.2em; }
nav ul { display: flex; flex-wrap: wrap; gap: 0.25rem 1rem; padding: 0; list-style: none; }
details { border: 1px solid var(--line); border-radius: 6px; margin-block: 0.5rem; padding: 0.5rem 0.75rem; }
summary { cursor: pointer; }
ul { padding-inline-start: 1.25rem; }
dt { font-weight: 600; margin-top: 0.5rem; }
dd { margin-inline-start: 1rem; }
`

/** Nothing but this page's own stylesheet: it has no script, image, form or frame. */
const POLICY =
    "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

/** `/api/docs`, open to anyone as the document is. `documentJson` answers what `openapi.json` does. */
export function referenceRoutes(app: Hono, documentJson: () => string) {
    // Once per process: the document is of the routes mounted, which do not change.
    let page: string | undefined

    app.get('/api/docs', (c) => {
        page ??= referencePage(JSON.parse(documentJson()) as ApiDocument)

        return c.body(page, 200, {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': POLICY
        })
    })
    app.get('/api/docs/', (c) => c.redirect('/api/docs', 301))
    app.get('/api/docs/style.css', (c) => c.body(STYLE, 200, { 'content-type': 'text/css; charset=utf-8' }))
}
