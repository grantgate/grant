// SPDX-License-Identifier: Apache-2.0
// SafeFetch on the Node transport against real sockets (.plan/13 §7.5). Test hosts resolve through an
// injected resolver to 127.0.0.1, which the tests opt in like GRANT_EGRESS_ALLOW_PRIVATE would.

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TLSSocket } from 'node:tls'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseEgressAllowPrivate } from '../egress/policy.ts'
import { createSafeFetch } from '../egress/safe-fetch.ts'
import { ConnectorError } from '../errors.ts'
import { told } from '../told.fixtures.ts'
import type { SafeFetch } from '../types.ts'
import { createNodeTransport, type NodeTransportOptions } from './transport.ts'

type Handler = (request: IncomingMessage, response: ServerResponse) => void

const routes: Record<string, Handler> = {
    '/ok': (_, response) => response.end('hello'),
    '/echo': (request, response) => {
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ method: request.method, headers: request.headers }))
    },
    '/to-metadata': (_, response) => {
        response.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' })
        response.end()
    },
    '/to-other': (_, response) => {
        response.writeHead(307, { location: `http://other.test:${port}/echo` })
        response.end()
    },
    '/endless': (_, response) => {
        // Two gigabytes, written only as fast as the client reads.
        response.writeHead(200, { 'content-type': 'application/octet-stream' })
        const chunk = Buffer.alloc(64 * 1024)
        let sent = 0
        const write = () => {
            while (sent < 2 ** 31 && response.write(chunk)) {
                sent += chunk.length
            }
        }
        response.on('drain', write)
        write()
    },
    '/slow-headers': () => {
        // Accepts the request and never answers: a slowloris server.
    },
    '/reset': (request, response) => {
        response.writeHead(200, { 'content-length': '100' })
        response.write('part')
        setTimeout(() => request.socket.destroy(), 10)
    },
    '/slow-body': (_, response) => {
        response.writeHead(200)
        response.write('a')
        // ...and nothing more.
    }
}

for (let n = 0; n < 5; n++) {
    routes[`/chain${n}`] = (_, response) => {
        response.writeHead(302, { location: `/chain${n + 1}` })
        response.end()
    }
}

const handle: Handler = (request, response) => {
    const route = routes[new URL(request.url ?? '/', 'http://x').pathname]

    if (route) {
        route(request, response)
    } else {
        response.writeHead(404)
        response.end()
    }
}

let server: Server
let port = 0
let closedPort = 0
const lookups: string[] = []

/** Resolves *.test to 127.0.0.1 and counts lookups; `rebind.test` would answer a private address second. */
const resolve = async (host: string) => {
    lookups.push(host)

    if (host === 'rebind.test') {
        return lookups.filter((h) => h === host).length === 1 ? ['127.0.0.1'] : ['10.0.0.1']
    }

    if (host === 'slow-dns.test') {
        // Never answers, so only the request's own deadline can end it.
        return new Promise<string[]>(() => {})
    }

    if (host === 'dual.test') {
        // An IPv6 address first that this machine cannot reach, then a reachable IPv4 one.
        return ['fd00::dead:beef', '127.0.0.1']
    }

    if (host === 'mixed.test') {
        return ['140.82.112.3', '127.0.0.1']
    }

    return host.endsWith('.test') ? ['127.0.0.1'] : []
}

const privateAccess = parseEgressAllowPrivate('safe.test,other.test,rebind.test,slow-dns.test,dual.test')
const policy = { privateAccess, hostAllowlist: ['*.test'] }

function safeFetch(options: NodeTransportOptions = {}): SafeFetch {
    return told(
        createSafeFetch({
            transport: createNodeTransport({ resolve, ...options }),
            policy,
            version: 'test'
        })
    )
}

async function failure(promise: Promise<unknown>) {
    try {
        await promise
    } catch (error) {
        expect(error).toBeInstanceOf(ConnectorError)
        return error as ConnectorError
    }

    throw new Error('expected a failure')
}

const listen = (s: Server) =>
    new Promise<number>((done) => s.listen(0, '127.0.0.1', () => done((s.address() as AddressInfo).port)))

beforeAll(async () => {
    server = createServer(handle)
    port = await listen(server)

    const closed = createServer()

    closedPort = await listen(closed)
    await new Promise((done) => closed.close(done))
})

afterAll(async () => {
    server.closeAllConnections()
    await new Promise((done) => server.close(done))
})

describe('SafeFetch on Node', () => {
    it('connects to the checked address and sends the original host name', async () => {
        const response = await safeFetch()(`http://safe.test:${port}/echo`)
        const body = (await response.json()) as { headers: Record<string, string> }

        expect(response.status).toBe(200)
        expect(body.headers.host).toBe(`safe.test:${port}`)
        expect(body.headers['user-agent']).toBe('Grant/test')
    })

    it('resolves once, so a rebinding DNS answer is never used', async () => {
        lookups.length = 0

        expect(await (await safeFetch()(`http://rebind.test:${port}/ok`)).text()).toBe('hello')
        expect(lookups).toEqual(['rebind.test'])
    })

    it('refuses a host whose addresses mix public and private, before connecting', async () => {
        const error = await failure(safeFetch()(`https://mixed.test:${port}/ok`))

        expect(error).toMatchObject({ code: 'egress_blocked', options: { sentToProvider: 'no' } })
    })

    it('refuses a redirect to the metadata service', async () => {
        const error = await failure(safeFetch()(`http://safe.test:${port}/to-metadata`))

        expect(error).toMatchObject({ code: 'egress_blocked', options: { sentToProvider: 'yes' } })
        expect(error.message).toContain('metadata')
    })

    it('stops a redirect chain after 3 hops', async () => {
        expect((await failure(safeFetch()(`http://safe.test:${port}/chain0`))).message).toContain(
            'more than 3 times'
        )
    })

    it('drops Authorization when a redirect goes to another origin', async () => {
        const response = await safeFetch()(`http://safe.test:${port}/to-other`, {
            headers: { authorization: 'Bearer secret' }
        })
        const body = (await response.json()) as { headers: Record<string, string> }

        expect(body.headers.host).toBe(`other.test:${port}`)
        expect(body.headers.authorization).toBeUndefined()
    })

    it('stops reading a 2 GiB response at the cap', async () => {
        const error = await failure(safeFetch()(`http://safe.test:${port}/endless`))

        expect(error).toMatchObject({ code: 'response_too_large', options: { sentToProvider: 'yes' } })
    })

    it('gives up on a server that never sends headers (slowloris)', async () => {
        const error = await failure(
            safeFetch({ headersTimeoutMs: 200 })(`http://safe.test:${port}/slow-headers`)
        )

        // The request reached the server: it may have acted on it.
        expect(error).toMatchObject({ code: 'timeout', options: { sentToProvider: 'unknown' } })
    })

    it('gives up on a body that never finishes, within the total timeout', async () => {
        const error = await failure(safeFetch()(`http://safe.test:${port}/slow-body`, { timeoutMs: 300 }))

        expect(error).toMatchObject({ code: 'timeout', options: { sentToProvider: 'yes' } })
    })

    it('ends the request when its deadline passes during DNS, before connecting', async () => {
        const error = await failure(safeFetch()(`http://slow-dns.test:${port}/ok`, { timeoutMs: 200 }))

        expect(error).toMatchObject({ code: 'timeout', options: { sentToProvider: 'no' } })
    })

    it('reports a caller cancelling a hanging request as cancelled', async () => {
        const caller = new AbortController()
        const pending = safeFetch()(`http://safe.test:${port}/slow-headers`, { signal: caller.signal })

        setTimeout(() => caller.abort(), 100)
        expect(await failure(pending)).toMatchObject({
            code: 'cancelled',
            options: { retryable: false, sentToProvider: 'unknown' }
        })
    })

    it('turns a reset during the body into a ConnectorError that says it was sent', async () => {
        expect(await failure(safeFetch()(`http://safe.test:${port}/reset`))).toMatchObject({
            code: 'unavailable',
            options: { sentToProvider: 'yes' }
        })
    })

    it('falls back to another checked address when the first is unreachable', async () => {
        expect(await (await safeFetch()(`http://dual.test:${port}/ok`)).text()).toBe('hello')
    })

    it('lets http reach a host name whose address is in an allowed range', async () => {
        const ranged = createSafeFetch({
            transport: createNodeTransport({ resolve: async () => ['127.0.0.1'] }),
            policy: { privateAccess: parseEgressAllowPrivate('127.0.0.0/8'), hostAllowlist: ['*.corp'] },
            version: 'test'
        })

        expect(await (await ranged(`http://jenkins.corp:${port}/ok`)).text()).toBe('hello')
    })

    it('knows a refused connection never reached the server', async () => {
        const error = await failure(safeFetch()(`http://safe.test:${closedPort}/ok`))

        expect(error).toMatchObject({ code: 'unavailable', options: { sentToProvider: 'no' } })
        expect(error.message).toContain('ECONNREFUSED')
    })

    it('reports a name that does not resolve as never sent', async () => {
        const error = await failure(
            createSafeFetch({
                transport: createNodeTransport({ resolve: () => Promise.reject(new Error('ENOTFOUND')) }),
                policy: { privateAccess: parseEgressAllowPrivate(undefined) },
                version: 'test'
            })('https://nowhere.example.com/')
        )

        expect(error).toMatchObject({ code: 'unavailable', options: { sentToProvider: 'no' } })
    })
})

const openssl = (() => {
    try {
        execFileSync('openssl', ['version'], { stdio: 'ignore' })
        return true
    } catch {
        return false
    }
})()

describe.skipIf(!openssl)('SafeFetch on Node over TLS', () => {
    let tls: Server
    let tlsPort = 0
    let ca = ''
    const servernames: Array<string | false | null> = []
    const folder = mkdtempSync(join(tmpdir(), 'grant-safe-fetch-'))

    beforeAll(async () => {
        const key = join(folder, 'key.pem')
        const cert = join(folder, 'cert.pem')

        execFileSync(
            'openssl',
            [
                'req',
                '-x509',
                '-newkey',
                'ec',
                '-pkeyopt',
                'ec_paramgen_curve:prime256v1',
                '-nodes',
                '-keyout',
                key,
                '-out',
                cert,
                '-days',
                '1',
                '-subj',
                '/CN=safe.test',
                '-addext',
                'subjectAltName=DNS:safe.test,IP:127.0.0.1'
            ],
            { stdio: 'ignore' }
        )
        ca = readFileSync(cert, 'utf8')
        tls = createHttpsServer({ key: readFileSync(key), cert: ca }, (request, response) => {
            servernames.push((request.socket as TLSSocket).servername)

            if (request.url === '/to-http') {
                response.writeHead(302, { location: `http://safe.test:${port}/ok` })
                response.end()
                return
            }

            response.end('secure')
        })
        tlsPort = await listen(tls)
    })

    afterAll(async () => {
        tls.closeAllConnections()
        await new Promise((done) => tls.close(done))
        rmSync(folder, { recursive: true, force: true })
    })

    it('connects to the pinned address with the host name as SNI and verifies its certificate', async () => {
        expect(await (await safeFetch({ ca })(`https://safe.test:${tlsPort}/`)).text()).toBe('secure')
        expect(servernames.at(-1)).toBe('safe.test')
    })

    it('sends no SNI to an IP literal, as RFC 6066 requires', async () => {
        const warnings: string[] = []
        const onWarning = (warning: Error) => warnings.push(warning.message)
        const literal = createSafeFetch({
            transport: createNodeTransport({ ca }),
            policy: { privateAccess: parseEgressAllowPrivate('127.0.0.1/32'), hostAllowlist: ['127.0.0.1'] },
            version: 'test'
        })

        process.on('warning', onWarning)

        try {
            expect(await (await literal(`https://127.0.0.1:${tlsPort}/`)).text()).toBe('secure')
        } finally {
            process.off('warning', onWarning)
        }

        expect(servernames.at(-1)).toBe(false)
        expect(warnings.join(' ')).not.toContain('RFC 6066')
    })

    it('rejects a certificate it cannot verify, as never sent', async () => {
        const error = await failure(safeFetch()(`https://safe.test:${tlsPort}/`))

        expect(error).toMatchObject({ code: 'unavailable', options: { sentToProvider: 'no' } })
    })

    it('does not follow https to http', async () => {
        const error = await failure(safeFetch({ ca })(`https://safe.test:${tlsPort}/to-http`))

        expect(error.message).toContain('from https to http')
    })
})
