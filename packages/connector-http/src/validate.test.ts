// SPDX-License-Identifier: Apache-2.0
import type { ExecutorValidationInput } from '@grantgate/connector-sdk'
import { describe, expect, it } from 'vitest'
import { readConfig, validateHttpRequest } from './config.ts'

const codes = (config: unknown, more: Partial<ExecutorValidationInput> = {}) =>
    validateHttpRequest({ config, mappingKeys: [], resultMode: 'callback', ...more }).map((issue) =>
        issue.code.replace('executor.http.', '')
    )

describe('validateHttpRequest', () => {
    it('accepts the defaults and a full config with templates', () => {
        expect(codes({})).toEqual([])
        expect(
            codes({
                method: 'PUT',
                path: '/apps/{{ project.slug }}/releases/{{ release.tag }}?by={{ actor.name }}',
                headers: {
                    'X-Env': '{{ environment.id }}',
                    Authorization: 'Token {{ secrets.API_TOKEN }}'
                },
                auth: { type: 'none' },
                contentType: 'form',
                timeoutMs: 30_000,
                success: { statusCodes: [200, 202] },
                runRef: { pointer: '/id', urlPointer: '/links/0' },
                links: [{ label: 'Logs', pointer: '/logs~1url' }],
                includeGrantContext: true,
                retryOnConnectError: false
            })
        ).toEqual([])
        expect(codes({ success: { statusCodes: '200-204' } })).toEqual([])
        expect(codes({ auth: { type: 'basic', username: 'ci', secret: '{{ secrets.API_TOKEN }}' } })).toEqual(
            []
        )
    })

    it.each([
        [{ method: 'HEAD' }, 'invalid_method'],
        [{ path: 'deploys' }, 'invalid_path'],
        [{ path: '/a/../b' }, 'invalid_path'],
        [{ path: '{{ inputs.path }}' }, 'invalid_path'],
        [{ path: '/hooks/{{ secrets.API_TOKEN }}' }, 'invalid_path'],
        [{ url: 'https://deploy.acme.example' }, 'url_unsupported'],
        [{ headers: ['X: 1'] }, 'invalid_header'],
        [{ headers: { 'X Env': '1' } }, 'invalid_header'],
        [{ headers: { 'X-Env': 'a\r\nB: c' } }, 'invalid_header'],
        [{ headers: { 'X-Env': 1 } }, 'invalid_header'],
        [{ headers: { 'X-A': '1', 'x-a': '2' } }, 'invalid_header'],
        [{ headers: { Host: 'evil.example' } }, 'reserved_header'],
        [{ headers: { 'content-length': '1' } }, 'reserved_header'],
        [{ headers: { 'Content-Type': 'text/xml' } }, 'reserved_header'],
        [{ headers: { 'Idempotency-Key': '1' } }, 'reserved_header'],
        [{ headers: { 'X-Grant-Context': 'e30' } }, 'reserved_header'],
        [{ auth: { type: 'digest' } }, 'invalid_auth'],
        [{ auth: { type: 'bearer', secret: 'typed-in-the-config' } }, 'invalid_auth'],
        [{ auth: { type: 'basic', secret: '{{ secrets.API_TOKEN }}' } }, 'invalid_auth'],
        [{ auth: { type: 'header', secret: '{{ secrets.API_TOKEN }}' } }, 'invalid_auth'],
        [{ auth: { type: 'header', name: 'Host', secret: '{{ secrets.T }}' } }, 'reserved_header'],
        [
            { headers: { authorization: 'x' }, auth: { type: 'bearer', secret: '{{ secrets.T }}' } },
            'auth_header_conflict'
        ],
        [
            { headers: { 'X-Key': 'x' }, auth: { type: 'header', name: 'x-key', secret: '{{ secrets.T }}' } },
            'auth_header_conflict'
        ],
        [{ auth: { type: 'standard_webhooks', webhookKeyId: 'k' } }, 'standard_webhooks_unsupported'],
        [{ contentType: 'xml' }, 'invalid_content_type'],
        [{ timeoutMs: 30_001 }, 'invalid_timeout'],
        [{ timeoutMs: 1.5 }, 'invalid_timeout'],
        [{ timeoutMs: true }, 'invalid_timeout'],
        [{ success: { statusCodes: [] } }, 'invalid_success_codes'],
        [{ success: { statusCodes: '204-200' } }, 'invalid_success_codes'],
        [{ success: 200 }, 'invalid_success_codes'],
        [{ runRef: { pointer: 'id' } }, 'invalid_run_ref'],
        [{ runRef: { pointer: '/id', urlPointer: '/a~2' } }, 'invalid_run_ref'],
        [{ runRef: { pointer: '/{{ secrets.T }}' } }, 'invalid_run_ref'],
        [{ links: [{ pointer: '/url' }] }, 'invalid_links'],
        [{ links: Array(11).fill({ label: 'L', pointer: '/u' }) }, 'invalid_links'],
        [{ links: [{ label: '{{ secrets.T }}', pointer: '/u' }] }, 'invalid_links'],
        [{ includeGrantContext: 'yes' }, 'invalid_flag'],
        [{ path: null }, 'invalid_path'],
        [{ links: [{ label: 'Logs\u200b', pointer: '/u' }] }, 'invalid_links'],
        [{ links: [{ label: 'Logs\ud800', pointer: '/u' }] }, 'invalid_links'],
        [{ links: [{ label: 'Logs\nmore', pointer: '/u' }] }, 'invalid_links'],
        [{ status: { path: '/s' } }, 'status_unsupported']
    ])('reports %j as %s', (config, code) => {
        expect(codes(config)).toEqual([code])
    })

    it.each([
        '{{ secrets["T"] }}',
        "{{ secrets['T'] }}",
        '{{\tsecrets.T\t}}',
        '{{ release.tag | default("{{") }}{{ secrets.T }}',
        '\\\\{{ a }}{{ secrets.T }}'
    ])('reads %j as a reference to a secret', (template) => {
        expect(codes({ auth: { type: 'bearer', secret: template } })).toEqual([])
        expect(codes({ links: [{ label: template, pointer: '/u' }] })).toEqual(['invalid_links'])
    })

    it.each([
        '\\{{ secrets.T }}',
        '{{ release.tag | default("}} {{ secrets.T }}") }}',
        "{{ release.tag | default('\\'}} {{ secrets.T }}') }}",
        '{{ secretsX.T }}',
        '{{ release.fields.secrets }}'
    ])('reads no secret in %j', (template) => {
        expect(codes({ auth: { type: 'bearer', secret: template } })).toEqual(['invalid_auth'])
        expect(codes({ links: [{ label: template, pointer: '/u' }] })).toEqual([])
    })

    it('reads a template in one pass, however many braces it holds', () => {
        for (const piece of ['{', '{{ "', '\\{{', '{{}}']) {
            expect(codes({ headers: { 'X-A': `${piece.repeat(1_000_000)}\n` } })).toEqual(['invalid_header'])
        }
    })

    it.each([
        ['a line break', { type: 'bearer', secret: 'a\nb {{ secrets.T }}' }],
        ['a character past Latin-1', { type: 'bearer', secret: '{{ secrets.T }} ☃' }],
        ['over 8 KB', { type: 'bearer', secret: `${'x'.repeat(5000)}{{ secrets.T }}${'y'.repeat(5000)}` }],
        ['a CRLF', { type: 'header', name: 'X-Key', secret: '{{ secrets.T }}\r\n' }],
        ['a user name on two lines', { type: 'basic', username: 'ci\nci', secret: '{{ secrets.T }}' }],
        [
            'a colon after a reference',
            { type: 'basic', username: '{{ secrets.U }}:', secret: '{{ secrets.T }}' }
        ],
        ['a tab in a password', { type: 'basic', username: 'ci', secret: 'a\tb{{ secrets.T }}' }],
        ['a user name over 8 KB', { type: 'basic', username: 'x'.repeat(9000), secret: '{{ secrets.T }}' }]
    ])('refuses auth that dispatch could not send: %s', (_, auth) => {
        expect(codes({ auth })).toEqual(['invalid_auth'])
    })

    it('checks the length of a header across its parts', () => {
        const value = `${'x'.repeat(5000)}{{ actor.name }}${'y'.repeat(5000)}`

        expect(codes({ headers: { 'X-A': value } })).toEqual(['invalid_header'])
    })

    it.each(['Accept-Encoding', 'Content-Encoding', 'Content-Range', 'Range'])(
        'keeps %s for itself',
        (name) => {
            expect(codes({ headers: { [name]: '1' } })).toEqual(['reserved_header'])
        }
    )

    it('leaves the headers a target may need', () => {
        const names = ['Accept', 'Cookie', 'Prefer', 'If-Match', 'If-None-Match', 'X-HTTP-Method-Override']

        expect(codes({ headers: Object.fromEntries(names.map((name) => [name, '1'])) })).toEqual([])
    })

    it.each([
        ['X Env', 'beginning "X"'],
        ['Authorization: Bearer sentinel', 'beginning "Authorization"'],
        ['ghp_sentinel token', 'beginning "ghp"'],
        ['(sentinel)', 'A header name'],
        ['sentinel'.repeat(20), 'longer than 100']
    ])('says which header name is wrong: %j', (name, said) => {
        const [issue] = validateHttpRequest({
            config: { headers: { [name]: '1' } },
            mappingKeys: [],
            resultMode: 'manual'
        })

        expect(issue?.message).toContain(said)
        expect(issue?.message).not.toContain('sentinel')
    })

    it('returns issues for any JSON value, in every field', () => {
        const odd = [
            'null',
            '0',
            '-1',
            '1.5',
            '1e999',
            'true',
            '""',
            '"x"',
            '[]',
            '[null]',
            '[[]]',
            '{}',
            '{"toString":1,"valueOf":1}',
            '[{"toString":1,"valueOf":1}]',
            '{"__proto__":{"toString":1}}'
        ]
        const fields = [
            'method',
            'path',
            'url',
            'headers',
            'headers.X',
            'auth',
            'auth.type',
            'auth.name',
            'auth.secret',
            'auth.username',
            'contentType',
            'timeoutMs',
            'success',
            'success.statusCodes',
            'runRef',
            'runRef.pointer',
            'runRef.urlPointer',
            'links',
            'links.0',
            'links.0.label',
            'links.0.pointer',
            'status',
            'includeGrantContext',
            'retryOnConnectError'
        ]

        for (const field of fields) {
            for (const value of odd) {
                const inner = field
                    .split('.')
                    .reduceRight((built, key) => (key === '0' ? `[${built}]` : `{"${key}":${built}}`), value)

                for (const type of ['bearer', 'basic', 'header']) {
                    const config = JSON.parse(inner)

                    if (config.auth?.constructor === Object)
                        config.auth = {
                            type,
                            name: 'X-K',
                            secret: '{{ secrets.T }}',
                            username: 'u',
                            ...config.auth
                        }

                    expect(() => codes(config), `${field} = ${value}`).not.toThrow()
                }
            }
        }
    })

    it('adds a path only when one is written', () => {
        const path = (config: object) => readConfig(config, (value) => [String(value)]).config.path

        expect(path({})).toBeUndefined()
        expect(path({ path: '/' })).toBe('/')
    })

    it('checks the result mode and the mapping against the config', () => {
        expect(codes({}, { resultMode: 'provider_status' })).toEqual(['provider_status_unsupported'])
        expect(codes({ includeGrantContext: false })).toEqual(['callback_needs_context'])
        expect(codes({ includeGrantContext: false }, { resultMode: 'manual' })).toEqual([])
        expect(codes({ method: 'GET' }, { mappingKeys: ['tag'] })).toEqual(['get_has_no_body'])
    })
})
