// SPDX-License-Identifier: Apache-2.0
// The http connector may not import the renderer (07 §12): it reads templates as written with its own
// scanner, and rendered secrets by shape. Both are checked here, where the two are at hand.

import { validateHttpRequest } from '@grantgate/connector-http'
import { createTestContext } from '@grantgate/connector-sdk/testing'
import { parseTemplate, render } from '@grantgate/expression'
import { expect, it } from 'vitest'
import { MODULES } from './connectors.ts'

it('sends what the renderer made of an action, reading its secrets last', async () => {
    const written = {
        path: '/apps/{{ project.slug }}',
        headers: {
            'X-Sign': 'key {{ secrets.SIGNING_KEY }}',
            'X-Note': '{{ inputs.note }}'
        },
        auth: { type: 'bearer', secret: '{{ secrets.API_TOKEN }}' }
    }
    const { value, error } = render(
        written,
        // An input that names a secret stays the text it is.
        { project: { slug: 'web' }, inputs: { note: '{{ secrets.API_TOKEN }}' } },
        { context: 'executor.config', target: 'text', field: { secrets: true } }
    )
    const ctx = createTestContext({
        connection: { kind: 'http', config: { baseUrl: 'https://deploy.acme.example' } },
        secrets: { API_TOKEN: 'token-1', SIGNING_KEY: 'key-1' },
        fakes: [
            { url: 'https://deploy.acme.example', fetch: async () => new Response(null, { status: 202 }) }
        ]
    })

    expect(error).toBeUndefined()
    await MODULES.get('http')
        ?.create(ctx)
        .executors?.['http.request']?.dispatch({
            run: {
                id: 'run-1',
                number: 1,
                url: 'https://grant.example.com/runs/run-1',
                actor: { id: 'u1', label: 'alice@example.com' },
                source: 'web'
            },
            release: { tag: 'v1.0.0' },
            action: { id: 'deploy', label: 'Deploy' },
            config: { ...(value as object), includeGrantContext: false },
            mapping: { kind: 'none' },
            idempotencyKey: 'run-1'
        })

    expect(ctx.http.recorder.requests).toEqual([
        expect.objectContaining({
            url: 'https://deploy.acme.example/apps/web',
            headers: expect.objectContaining({
                authorization: 'Bearer token-1',
                'x-sign': 'key key-1',
                'x-note': '{{ secrets.API_TOKEN }}'
            })
        })
    ])
})

it('sends the numbers and timestamps the renderer keeps, to the base URL when no path is written', async () => {
    const { value, error } = render(
        { count: '{{ inputs.count }}', at: '{{ release.publishedAt }}', note: 'run {{ inputs.count }}' },
        { inputs: { count: 7n }, release: { publishedAt: new Date('2026-01-02T03:04:05Z') } },
        { context: 'mapping', target: 'body-json' }
    )
    const ctx = createTestContext({
        connection: { kind: 'http', config: { baseUrl: 'https://deploy.acme.example/hooks/abc' } },
        fakes: [
            { url: 'https://deploy.acme.example', fetch: async () => new Response(null, { status: 202 }) }
        ]
    })

    expect(error).toBeUndefined()
    await MODULES.get('http')
        ?.create(ctx)
        .executors?.['http.request']?.dispatch({
            run: {
                id: 'run-1',
                number: 1,
                url: 'https://grant.example.com/runs/run-1',
                actor: { id: 'u1', label: 'alice@example.com' },
                source: 'web'
            },
            release: { tag: 'v1.0.0' },
            action: { id: 'deploy', label: 'Deploy' },
            config: { includeGrantContext: false },
            mapping: { kind: 'json', value: value as never },
            idempotencyKey: 'run-1'
        })

    expect(ctx.http.recorder.requests).toEqual([
        expect.objectContaining({
            url: 'https://deploy.acme.example/hooks/abc',
            body: '{"count":7,"at":"2026-01-02T03:04:05Z","note":"run 7"}'
        })
    ])
})

it.each([
    'plain: text',
    '{{ secrets.T }}',
    '{{secrets.T}}',
    '{{\tsecrets.T\t}}',
    '{{ secrets["T"] }}',
    "{{ secrets['a}}b'] }}",
    '{{ secrets }}',
    'key {{ secrets.T | upper }}!',
    '\\{{ secrets.T }}',
    '\\\\{{ secrets.T }}',
    '\\{{{ secrets.T }}',
    '{{ actor.name }}\\{{ secrets.T }}',
    '{ {{ secrets.T }} }',
    '{{ a }}{{ secrets.T }}',
    '{{ a | default("}} {{ secrets.T }}") }}',
    "{{ a | default('\\'}} {{ secrets.T }}') }}",
    '{{ a | default("{{") }}{{ secrets.T }}',
    '{{ a | default(":") }}',
    '{{ a | default("x}}") }}:',
    '{{ a["}}:"] }}',
    '{{ secretsX.T }}',
    '{{ secrets-x.T }}',
    '{{ release.fields.secrets }}',
    '}} {{ a }} "'
])('reads %j as the renderer’s parser does', (template) => {
    const { ast, issues } = parseTemplate(template)
    const parts = ast?.parts ?? []
    const secret = parts.some((part) => part.kind === 'interpolation' && part.path[0] === 'secrets')
    const text = parts.map((part) => (part.kind === 'text' ? part.value : '')).join('')
    const refused = (config: object) =>
        validateHttpRequest({ config, mappingKeys: [], resultMode: 'manual' }).length > 0

    expect(issues).toEqual([])
    // A label may hold no secret, and a basic user name no colon outside its references.
    expect(refused({ links: [{ label: template, pointer: '/u' }] })).toBe(secret)
    expect(refused({ auth: { type: 'basic', username: template, secret: '{{ secrets.T }}' } })).toBe(
        text.includes(':')
    )
})
