// SPDX-License-Identifier: Apache-2.0
// What of a connector's words is kept: no credential of the run, and never less than was accepted.

import { type ConnectorContext, ConnectorError, type DispatchResult } from '@grantgate/connector-sdk'
import { describe, expect, it, vi } from 'vitest'
import { memoryKv } from './connector-runtime.ts'
import { acceptedOf, failureOf, foundRefOf, watch, watched } from './run-dispatch-withholding.ts'

const SECRET = 'sentinel-secret-5c1f'
const TOKEN = 'installation-token-9a2b'
const RUN = '0190a000-0000-7000-8000-000000000001'

const holding = (...values: string[]) => {
    const seen = watch()
    for (const value of values) seen.add(value)
    return seen
}
const base64 = (text: string, as: 'base64' | 'base64url' = 'base64') => Buffer.from(text).toString(as)
const circular = () => {
    const node: Record<string, unknown> = { host: 'deploy.acme.example' }
    node.self = node
    return node
}
const nested = (levels: number): unknown => (levels === 0 ? 'clean' : { next: nested(levels - 1) })
const unreadable = () => ({
    get trap(): string {
        throw new Error('not to be read')
    }
})

describe('what counts as quoting a credential', () => {
    const basic = `Basic ${base64(`deployer:${SECRET}`)}`

    it.each<[string, unknown]>([
        ['the text of it', `the target said ${SECRET}.`],
        ['a key that holds it', { [SECRET]: true }],
        ['a list deep inside an object', { a: { b: [1, `x=${SECRET}`] } }],
        ['the Basic pair it is sent in', basic],
        ['the pair without its padding', basic.replace(/=+$/, '')],
        ['it in base64url', base64(`{"token":"${SECRET}"}`, 'base64url')],
        ['one line of a key', 'the line MIIEowIBAAKCAQEA was refused'],
        ['an object that holds itself', circular()],
        ['more nesting than is looked through', nested(9)],
        ['a property that cannot be read', unreadable()],
        ['a number', { pin: 90817263 }],
        ['a URL, which says it only when written', new URL(`https://ci.example/?t=${SECRET}`)],
        ['an object that says it only when written', { toJSON: () => SECRET }],
        ['a bigint, which cannot be written', 7n],
        ['the pair after a slash', `https://ci.example/t/${base64(`deployer:${SECRET}`)}`],
        ['the pair after a hyphen', `auth-${base64(`deployer:${SECRET}`)}`],
        ['the pair after an underscore', `key_${base64(`deployer:${SECRET}`)}`],
        ['the pair run on from a word', `token${base64(`deployer:${SECRET}`)}/next`]
    ])('%s', (_case, value) => {
        const key = '-----BEGIN KEY-----\nMIIEowIBAAKCAQEA\n-----END KEY-----'

        expect(holding(SECRET, key, '90817263').quoted(value)).toBe(true)
    })

    it.each<[string, unknown]>([
        ['ordinary words', 'the workflow deployment was accepted by the target'],
        ['another pair', `Basic ${base64('deployer:something-else')}`],
        ['nesting that is looked through', nested(7)],
        ['numbers and flags', { status: 202, ok: true, none: null }]
    ])('but not %s', (_case, value) => {
        expect(holding(SECRET).quoted(value)).toBe(false)
    })

    it('takes no notice of a value of a few characters', () => {
        expect(holding('abc').quoted('abc')).toBe(false)
    })
})

describe('a credential that is part of the connection’s own host name', () => {
    const watching = () => {
        const seen = holding('acme', 'acme.example:8443-9f8e')
        watched(context().ctx, seen, { runId: RUN })
        return seen
    }

    it.each([
        'deploy.acme.example:8443 answered HTTP 500.',
        'deploy.acme.example could not be reached.',
        'GET https://deploy.acme.example:8443/b/7 found nothing at deploy.acme.example:8443'
    ])('is taken for the name: %s', (said) => {
        expect(watching().quoted(said)).toBe(false)
    })

    it.each([
        ['beside the name', 'deploy.acme.example:8443 refused the user acme'],
        ['in the path of an address there', 'https://deploy.acme.example:8443/acme'],
        ['in the name of another host', 'https://acme.example/b/7'],
        ['in a longer credential that runs past the name', 'deploy.acme.example:8443-9f8e'],
        ['in a Basic pair', base64('acme:another-password')]
    ])('is still found %s', (_case, said) => {
        expect(watching().quoted(said)).toBe(true)
    })
})

describe('a host name of one word', () => {
    const watching = (baseUrl: string) => {
        const seen = holding('jenkins')
        seen.own({ baseUrl })
        return seen
    }

    it('excuses the word nowhere, being one that may stand in any sentence', () => {
        expect(watching('http://jenkins').quoted('http://jenkins/job/7')).toBe(true)
        expect(watching('http://jenkins:8080').quoted('jenkins could not be reached')).toBe(true)
    })

    it('excuses it beside its port', () => {
        expect(watching('http://jenkins:8080').quoted('jenkins:8080 answered HTTP 500.')).toBe(false)
    })
})

/** A connector context that records what it is told to log. */
function context(log?: () => void) {
    const lines: [string, object | undefined][] = []
    const said = (message: string, fields?: object) => {
        log?.()
        lines.push([message, fields])
    }
    const ctx = {
        secrets: { get: async () => SECRET, getOptional: async () => undefined },
        kv: memoryKv({ now: () => new Date() }),
        log: { debug: said, info: said, warn: said, error: said },
        connection: { config: { baseUrl: 'https://deploy.acme.example:8443/api', region: 'acme' } }
    } as unknown as ConnectorContext

    return { ctx, lines }
}
const WITHHELD_LINE = ['A connector log line is withheld: it may quote a credential.', { runId: RUN }]

describe('a connector context that is watched', () => {
    it('remembers the secrets read through it', async () => {
        const seen = watch()
        const { ctx } = context()

        expect(await watched(ctx, seen, { runId: RUN }).secrets.get('API_TOKEN')).toBe(SECRET)

        expect(seen.quoted(`Bearer ${SECRET}`)).toBe(true)
    })

    it.each(['set', 'get'] as const)('remembers a credential that passes through kv.%s', async (way) => {
        const seen = watch()
        const { ctx } = context()
        const kv = watched(ctx, seen, { runId: RUN }).kv

        if (way === 'set') await kv.set('token', { value: TOKEN }, 60)
        else {
            await ctx.kv.set('token', TOKEN, 60)
            expect(await kv.get('token')).toBe(TOKEN)
        }

        expect(seen.quoted(`Bearer ${TOKEN}`)).toBe(true)
    })

    it('takes a short value kept in kv for no credential', async () => {
        const seen = watch()
        const kv = watched(context().ctx, seen, { runId: RUN }).kv

        await kv.set('default-branch', 'trunk', 60)
        await kv.delete('default-branch')

        expect(seen.quoted('refs/heads/trunk')).toBe(false)
        expect(await kv.get('default-branch')).toBeUndefined()
    })

    it('says which run a line is about, and withholds one that may quote a credential', async () => {
        const seen = holding(SECRET)
        const { ctx, lines } = context()
        const { log } = watched(ctx, seen, { runId: RUN })

        log.info('the target is slow', { host: 'deploy.acme.example' })
        log.debug(`sent ${SECRET}`)
        log.warn('the client', circular() as Record<string, unknown>)
        log.error('the answer', unreadable())

        expect(lines).toEqual([
            ['the target is slow', { host: 'deploy.acme.example', runId: RUN }],
            WITHHELD_LINE,
            WITHHELD_LINE,
            WITHHELD_LINE
        ])
    })

    it('never throws into the connector for a line that cannot be written', () => {
        const failing = vi.fn(() => {
            throw new Error('the log is closed')
        })

        expect(() =>
            watched(context(failing).ctx, watch(), { runId: RUN }).log.info('accepted')
        ).not.toThrow()
        expect(failing).toHaveBeenCalled()
    })
})

describe('what an accepted call leaves on the run', () => {
    const accepted = (result: DispatchResult, ...held: string[]) => acceptedOf(result, RUN, holding(...held))
    const ref = { id: 'build-7', url: 'https://deploy.acme.example/b/7', data: { repo: 'acme/app', n: 7 } }

    it('is all of an answer that quotes nothing', () => {
        const state = { httpStatus: 202, links: [{ label: 'Logs', url: 'https://ci.example/7' }] }

        expect(accepted({ externalRef: ref, state, completed: 'succeeded' }, SECRET)).toEqual({
            accepted: { externalRef: ref, state, completed: 'succeeded' },
            withheld: []
        })
    })

    // A basic auth user name that is also in the target's address.
    it('keeps the id of a reference whose address quotes one', () => {
        expect(accepted({ externalRef: { id: 'build-7', url: ref.url } }, 'acme')).toEqual({
            accepted: { externalRef: { id: 'build-7' } },
            withheld: ['externalRef.url']
        })
    })

    it('keeps the run known by its own id where the provider’s id quotes one', () => {
        expect(accepted({ externalRef: { id: SECRET, url: 'https://ci.example/7' } }, SECRET)).toEqual({
            accepted: { externalRef: { id: RUN, url: 'https://ci.example/7' } },
            withheld: ['externalRef.id']
        })
    })

    it('takes its own run id for no credential, whatever is found in it', () => {
        expect(accepted({ externalRef: { id: RUN } }, '7000')).toEqual({
            accepted: { externalRef: { id: RUN } },
            withheld: []
        })
    })

    it('leaves out only the entries of data and state that quote one', () => {
        const state = {
            httpStatus: 202,
            echoed: { token: SECRET },
            links: [
                { label: 'Logs', url: 'https://ci.example/7' },
                { label: 'Echo', url: `https://ci.example/${SECRET}` }
            ],
            [SECRET]: true
        }
        const data = { repo: 'acme/app', echo: SECRET }

        expect(accepted({ externalRef: { id: 'build-7', data }, state }, SECRET)).toEqual({
            accepted: {
                externalRef: { id: 'build-7', data: { repo: 'acme/app' } },
                state: { httpStatus: 202, links: [{ label: 'Logs', url: 'https://ci.example/7' }] }
            },
            withheld: ['externalRef.data', 'state']
        })
    })

    it('leaves out what cannot be looked through', () => {
        expect(accepted({ state: { ok: true, client: circular() } }, SECRET)).toEqual({
            accepted: { state: { ok: true } },
            withheld: ['state']
        })
        expect(accepted({ state: unreadable() }, SECRET)).toEqual({
            accepted: { state: {} },
            withheld: ['state']
        })
    })

    it('leaves out what no store would take, and says so', () => {
        const state = {
            httpStatus: 202,
            big: 7n,
            nul: 'a\u0000b',
            half: { text: '\uD800' },
            'key\u0000': true,
            list: ['fine', 'b\u0000', 7n]
        }
        const externalRef = { id: 'build\u0000', url: 'https://ci.example/\uDC00', data: { n: 7n as never } }

        expect(accepted({ externalRef, state })).toEqual({
            accepted: {
                externalRef: { id: RUN, data: {} },
                state: { httpStatus: 202, list: ['fine'] }
            },
            withheld: ['externalRef.id', 'externalRef.url', 'externalRef.data', 'state']
        })
    })

    it('judges a value, and keeps it, as it is written', () => {
        const at = (path: string) => new URL(`https://ci.example/${path}`) as unknown as string

        expect(accepted({ externalRef: { id: '', url: at('7') } }, SECRET)).toEqual({
            accepted: { externalRef: { id: RUN, url: 'https://ci.example/7' } },
            withheld: []
        })
        expect(accepted({ externalRef: { id: '7', url: at(SECRET) } }, SECRET).accepted).toEqual({
            externalRef: { id: '7' }
        })
    })

    it('makes up no reference for an answer without one', () => {
        expect(accepted({ needsCorrelation: true, state: { echo: SECRET } }, SECRET)).toEqual({
            accepted: { needsCorrelation: true, state: {} },
            withheld: ['state']
        })
    })
})

describe('the reference to a run a lookup found', () => {
    const found = (ref: Parameters<typeof foundRefOf>[0], ...held: string[]) =>
        foundRefOf(ref, RUN, holding(...held))
    const address = 'https://deploy.acme.example/b/7'

    it('keeps its id when only its address or its data quote a credential', () => {
        const ref = { id: 'build-7', url: address, data: { repo: 'acme/app', echo: SECRET } }

        expect(found(ref, 'acme.example', SECRET)).toEqual({
            ref: { id: 'build-7', data: { repo: 'acme/app' } },
            withheld: ['externalRef.url', 'externalRef.data']
        })
        expect(found({ id: RUN }, '7000')).toEqual({ ref: { id: RUN }, withheld: [] })
    })

    it.each([
        ['quotes a credential', SECRET],
        ['no store would take', 'build\u0000'],
        ['is empty', '']
    ])('is none where the id %s', (_case, id) => {
        expect(found({ id, url: address }, SECRET).ref).toBeUndefined()
    })
})

describe('what a failed call is recorded as', () => {
    const running = new AbortController().signal
    const options = { retryable: false, sentToProvider: 'no' } as const

    it('keeps how it failed and drops what was said, when that quotes a credential', () => {
        const error = new ConnectorError('rate_limited', `said ${SECRET}`, {
            retryable: true,
            sentToProvider: 'yes',
            providerStatus: 429,
            retryAfterMs: 5000
        })

        const failure = failureOf(error, running, holding(SECRET))

        expect(failure).toMatchObject({
            code: 'rate_limited',
            options: { retryable: true, sentToProvider: 'yes', providerStatus: 429, retryAfterMs: 5000 }
        })
        expect(JSON.stringify([failure.message, failure])).not.toContain(SECRET)
    })

    it.each([
        ['without a status', undefined, 'unknown'],
        ['with a success status', 200, 'unknown'],
        ['with a redirect status', 307, 'unknown'],
        ['with a server’s error status', 502, 'unknown'],
        ['with a refusal’s status', 404, 'yes'],
        ['with a rate limit’s status', 429, 'yes'],
        // What may come after the request was taken on.
        ['with a timeout’s status', 408, 'unknown'],
        ['with a conflict’s status', 409, 'unknown'],
        ['with the status of a request sent too early', 425, 'unknown'],
        ['with a status that is not listed', 418, 'unknown']
    ])('takes `yes` %s for %s', (_case, providerStatus, sentToProvider) => {
        const error = new ConnectorError('unavailable', 'the answer broke off', {
            retryable: true,
            sentToProvider: 'yes',
            ...(providerStatus !== undefined && { providerStatus })
        })

        expect(failureOf(error, running, watch())).toMatchObject({ options: { sentToProvider } })
    })

    it.each<[string, string, string | undefined, string, string]>([
        ['the connector’s hint when only the message quotes', SECRET, 'Try later.', 'withheld', 'Try later.'],
        ['the message when only the hint quotes', 'Refused.', SECRET, 'Refused.', 'fixed'],
        ['a hint of its own for a message withheld', SECRET, undefined, 'withheld', 'fixed']
    ])('keeps %s', (_case, message, hint, kept, advice) => {
        const error = new ConnectorError('invalid_request', message, { ...options, ...(hint && { hint }) })

        const failure = failureOf(error, running, holding(SECRET)) as ConnectorError

        expect(failure.message).toBe(
            kept === 'withheld'
                ? 'The provider call failed, and what was said of it is withheld: it quoted a credential.'
                : kept
        )
        expect(failure.options.hint).toBe(
            advice === 'fixed'
                ? 'Check at the provider whether anything started, and check the connection’s settings, before you request the run again.'
                : advice
        )
    })

    it.each([
        ['Grant’s hint in place of one that quotes', SECRET, false, true],
        ['the connector’s, which looks first', 'Look first.', true, true],
        ['the connector’s, which does not', 'Try later.', false, undefined]
    ] as const)('says whether the hint kept looks first: %s', (_case, hint, theirs, looksFirst) => {
        const error = new ConnectorError('invalid_request', `said ${SECRET}`, {
            ...options,
            hint,
            ...(theirs && { hintLooksFirst: theirs })
        })

        const failure = failureOf(error, running, holding(SECRET)) as ConnectorError

        expect(failure.options.hintLooksFirst).toBe(looksFirst)
    })

    const name = (id: string) => ({ id })
    const words = { message: [name('failure.not_answered')], hint: [name('provider.unknown')] }

    it.each([
        ['message', SECRET, 'Try later.', [name('failure.withheld_message')], words.hint],
        ['hint', 'Refused.', SECRET, words.message, [name('failure.withheld_hint')]]
    ])('keeps the connector’s name for what is kept when its %s quotes', (_case, message, hint, ...kept) => {
        const error = new ConnectorError('invalid_request', message, { ...options, hint, words })

        const failure = failureOf(error, running, holding(SECRET)) as ConnectorError

        expect(failure.options.words).toEqual({ message: kept[0], hint: kept[1] })
    })

    it('drops a name whose parameter quotes a credential, whatever the sentence says', () => {
        const quoting = { id: 'failure.connection_off', params: { name: SECRET } }
        const error = new ConnectorError('invalid_request', 'Refused.', { ...options, words: quoting })

        const failure = failureOf(error, running, holding(SECRET)) as ConnectorError

        expect(failure.options).not.toHaveProperty('words')
        expect(failure.message).toBe('Refused.')
    })

    it('may be tried again when Grant stopped before anything left', () => {
        const stop = new AbortController()
        stop.abort()
        const error = new ConnectorError('cancelled', 'cancelled', options)

        expect(failureOf(error, running, watch())).toBe(error)
        expect(failureOf(error, stop.signal, watch())).toMatchObject({ options: { retryable: true } })
    })

    it('says nothing of what is not a connector’s failure', () => {
        expect(failureOf(new Error(SECRET), running, watch()).message).toBe(
            'The executor failed unexpectedly.'
        )
    })
})
