// SPDX-License-Identifier: Apache-2.0
import type { ExecutorValidationInput } from '@grantgate/connector-sdk'
import { describe, expect, it } from 'vitest'
import { readConfig, validateHttpRequest } from './config.ts'
import { http } from './index.ts'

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
        const names = ['Accept', 'Prefer', 'If-Match', 'If-None-Match', 'X-HTTP-Method-Override']

        expect(codes({ headers: Object.fromEntries(names.map((name) => [name, '1'])) })).toEqual([])
    })

    // A token and the header's name can be pasted into each other's place, so the name is never repeated.
    it.each([
        ['X Env', 'a character HTTP does not allow'],
        ['Authorization: Bearer sentinel', 'a character HTTP does not allow'],
        ['ghp_sentinel token', 'a character HTTP does not allow'],
        ['(sentinel)', 'a character HTTP does not allow'],
        ['sentinel'.repeat(20), 'longer than 100 characters']
    ])('says which header name is wrong by its place: %j', (name, said) => {
        const [issue] = validateHttpRequest({
            config: { headers: { 'X-Ok': '1', [name]: '1' } },
            mappingKeys: [],
            resultMode: 'manual'
        })

        expect(issue?.message).toContain('Header 2 of headers')
        expect(issue?.message).toContain(said)
        expect(issue?.message).not.toMatch(/sentinel|X Env|Authorization|ghp/)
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

describe('the check the module offers without a connection (CFG-502)', () => {
    it('is the one the executor has', () => {
        expect(http.validators?.['http.request']).toBe(validateHttpRequest)
    })
})

const secret = '{{ secrets.API_TOKEN }}'
const found = (config: unknown) => validateHttpRequest({ config, mappingKeys: [], resultMode: 'manual' })

// `path`, `headers` and the credentials are templates; the choices are written as they are (11 §18.2).
describe('HTTP settings with templates', () => {
    it.each<[string, object]>([
        ['part of a path', { path: '/apps/{{ project.slug }}?by={{ actor.id }}' }],
        ['a header', { headers: { 'X-Release': '{{ release.tag }}' } }],
        ['a credential', { auth: { type: 'basic', username: '{{ project.vars.USER }}', secret } }],
        ['part of a link label', { links: [{ label: '{{ release.tag }} logs', pointer: '/logs' }] }],
        // A template counts as one character, whatever is written before it.
        ['a label at its limit', { links: [{ label: `${'x'.repeat(98)}%{{ inputs.x }}`, pointer: '/u' }] }]
    ])('takes a template for %s', (_, config) => {
        expect(codes(config)).toEqual([])
    })

    it.each<[string, object, string]>([
        ['method', { method: '{{ project.vars.METHOD }}' }, 'invalid_method'],
        ['method', { method: 'P{{ inputs.x }}' }, 'invalid_method'],
        ['contentType', { contentType: '{{ project.vars.TYPE }}' }, 'invalid_content_type'],
        ['auth.type', { auth: { type: '{{ project.vars.AUTH }}' } }, 'invalid_auth'],
        ['auth.name', { auth: { type: 'header', name: 'X-{{ inputs.x }}', secret } }, 'invalid_auth'],
        ['success.statusCodes', { success: { statusCodes: '200-{{ inputs.x }}' } }, 'invalid_success_codes'],
        [
            'success.statusCodes',
            { success: { statusCodes: [200, '{{ inputs.x }}'] } },
            'invalid_success_codes'
        ],
        ['timeoutMs', { timeoutMs: '{{ inputs.x }}' }, 'invalid_timeout'],
        ['includeGrantContext', { includeGrantContext: '{{ inputs.x }}' }, 'invalid_flag'],
        ['retryOnConnectError', { retryOnConnectError: '{{ inputs.x }}' }, 'invalid_flag']
    ])('asks for %s to be chosen directly, given %j', (setting, config, code) => {
        const issues = found(config)

        expect(issues.map((issue) => issue.code)).toEqual([`executor.http.${code}`])
        expect(issues[0]?.message).toContain(`${setting} must be chosen directly, not written as a template.`)
    })

    it.each<[string, object]>([
        ['method', { method: secret }],
        ['method', { method: '{{ project.vars.METHOD }}{{ secrets.METHOD }}' }],
        ['contentType', { contentType: secret }],
        ['auth.type', { auth: { type: secret } }],
        ['auth.name', { auth: { type: 'header', name: `X-${secret}`, secret } }],
        ['success.statusCodes', { success: { statusCodes: secret } }],
        ['timeoutMs', { timeoutMs: secret }],
        ['includeGrantContext', { includeGrantContext: secret }],
        ['retryOnConnectError', { retryOnConnectError: secret }],
        ['runRef', { runRef: { pointer: `/data/${secret}` } }],
        ['runRef', { runRef: { pointer: '/id', urlPointer: `/${secret}` } }]
    ])('says a secret cannot be used in %s: %j', (setting, config) => {
        const issues = found(config)

        expect(issues).toHaveLength(1)
        expect(issues[0]?.message).toContain(`A secret cannot be used in ${setting}.`)
    })

    it.each<[object, string]>([
        [{ path: 'deploys/{{ release.tag }}' }, 'invalid_path'],
        // The leading `/` of a URL's path is literal (07 §11.6).
        [{ path: '{{ project.vars.BASE }}/deploys' }, 'invalid_path'],
        [{ path: '/a b/{{ release.tag }}' }, 'invalid_path'],
        [{ path: '{{ project.vars.BASE }}/../admin' }, 'invalid_path'],
        [{ path: `{{ project.vars.BASE }}/${secret}` }, 'invalid_path'],
        [{ runRef: { pointer: '{{ inputs.id }}' } }, 'invalid_run_ref'],
        [{ runRef: { pointer: '/a~{{ inputs.x }}' } }, 'invalid_run_ref']
    ])('refuses %j, whatever its templates give', (config, code) => {
        expect(codes(config, { resultMode: 'manual' })).toEqual([code])
    })
})

describe('what the configuration may hold of a credential', () => {
    it.each([
        { type: 'none', secret: 'hardcoded-token' },
        { type: 'none', secret: '' },
        { type: 'none', secret: null },
        { type: 'none', secret: '{{ project.vars.TOKEN }}' },
        { type: 'bearer', secret: 'hardcoded-token' }
    ])('asks for a secret wherever auth.secret is written: %j', (auth) => {
        const issues = found({ auth })

        expect(issues.map((issue) => issue.code)).toEqual(['executor.http.invalid_auth'])
        expect(issues[0]?.message).toContain('auth.secret must refer to a secret')
        expect(JSON.stringify(issues)).not.toContain('hardcoded-token')
    })

    it.each(['oauth', '{{ project.vars.AUTH }}', 'standard_webhooks'])(
        'asks for it too where the type %j is refused',
        (type) => {
            const issues = found({ auth: { type, secret: 'hardcoded-token' } })

            expect(issues).toHaveLength(2)
            expect(issues[1]?.message).toContain('auth.secret must refer to a secret')
            expect(JSON.stringify(issues)).not.toContain('hardcoded-token')
        }
    )

    it('takes a reference to a secret where none is sent', () => {
        expect(codes({ auth: { type: 'none', secret } })).toEqual([])
    })

    it.each([
        { type: 'none', password: 'hardcoded-token' },
        { type: 'bearer', secret, token: 'hardcoded-token' },
        { type: 'none', 'hardcoded-token': 'Authorization' }
    ])('refuses a key of auth that means nothing: %j', (auth) => {
        const issues = found({ auth })

        expect(issues.map((issue) => issue.code)).toEqual(['executor.http.invalid_auth'])
        expect(issues[0]?.message).toContain('auth takes only type, secret, username and name')
        expect(JSON.stringify(issues)).not.toContain('hardcoded-token')
    })

    // A published action is sent as before: only storing it is refused.
    it('lets dispatch send what an earlier publish accepted', () => {
        const read = () => ['x']
        const auth = { type: 'none', secret: 'hardcoded-token', extra: 1 }

        expect(readConfig({ auth }, read).issues).toEqual([])
    })

    it.each([
        ['Authorization', 'Bearer hardcoded-token'],
        ['authorization', 'Token {{ inputs.token }}'],
        ['Cookie', 'session=hardcoded-token']
    ])('warns of a %s header that refers to no secret', (name, value) => {
        const issues = found({ headers: { [name]: value } })

        expect(issues.map((issue) => `${issue.severity}:${issue.code}`)).toEqual([
            'warning:executor.http.header_without_secret'
        ])
        expect(issues[0]?.message).toContain(name)
        expect(JSON.stringify(issues)).not.toContain('hardcoded-token')
    })

    it.each<[string, object, string[]]>([
        ['a header that refers to a secret', { headers: { Authorization: `Token ${secret}` } }, []],
        ['any other header', { headers: { 'X-Api-Key': 'abc' } }, []],
        ['one Grant keeps for itself', { headers: { 'Proxy-Authorization': 'x' } }, ['reserved_header']],
        ['one that is not text', { headers: { Cookie: 1 } }, ['invalid_header']],
        [
            'one that auth sets too',
            { headers: { Authorization: 'x' }, auth: { type: 'bearer', secret } },
            ['auth_header_conflict']
        ]
    ])('does not warn of %s', (_, config, said) => {
        expect(codes(config)).toEqual(said)
    })
})
