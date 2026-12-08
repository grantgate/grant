// SPDX-License-Identifier: Apache-2.0
// SafeFetch in workerd (.plan/13 §7.4): no DNS pinning there, but every other check holds. Miniflare's
// outbound service stands in for the internet and records what the worker really sent.

import { fileURLToPath } from 'node:url'
import { Miniflare } from 'miniflare'
import { build } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

async function bundleWorker(): Promise<string> {
    const output = await build({
        configFile: false,
        logLevel: 'silent',
        resolve: { conditions: ['workerd', 'worker', 'import', 'module', 'default'] },
        ssr: { noExternal: true, target: 'webworker' },
        build: {
            ssr: fileURLToPath(new URL('./worker.fixtures.ts', import.meta.url).href),
            write: false,
            minify: false,
            target: 'es2023',
            rollupOptions: { output: { format: 'es', inlineDynamicImports: true } }
        }
    })
    const [result] = Array.isArray(output) ? output : [output]
    const chunk = (result as { output: { type: string; code?: string }[] }).output.find(
        (item) => item.type === 'chunk'
    )

    return chunk?.code ?? ''
}

/** What reached "the internet": method, URL and whether credentials came along. */
const outbound: Array<{ method: string; url: string; authorization: string | null }> = []

function internet(request: Request): Response {
    const url = new URL(request.url)

    outbound.push({
        method: request.method,
        url: request.url,
        authorization: request.headers.get('authorization')
    })

    switch (url.pathname) {
        case '/ok':
            return new Response(`hello from ${url.hostname}`)
        case '/to-metadata':
            return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } })
        case '/to-loopback':
            return new Response(null, { status: 302, headers: { location: 'https://[::ffff:127.0.0.1]/' } })
        case '/to-other':
            return new Response(null, { status: 307, headers: { location: 'https://cdn.example.net/ok' } })
        case '/large': {
            // 8 MiB with no Content-Length, so the cap must stop it while reading. (The 2 GiB case runs
            // against a real socket in node/transport.test.ts: Miniflare's outbound bridge keeps pulling an
            // endless source after the worker cancels it.)
            let left = 128

            return new Response(
                new ReadableStream({
                    pull(controller) {
                        if (left-- > 0) {
                            controller.enqueue(new Uint8Array(64 * 1024))
                        } else {
                            controller.close()
                        }
                    }
                })
            )
        }
        default:
            if (url.pathname.startsWith('/chain')) {
                const n = Number(url.pathname.slice('/chain'.length))
                return new Response(null, { status: 302, headers: { location: `/chain${n + 1}` } })
            }

            return new Response('not found', { status: 404 })
    }
}

describe('SafeFetch on Workers', () => {
    let mf: Miniflare

    beforeAll(async () => {
        mf = new Miniflare({
            modules: [{ type: 'ESModule', path: 'worker.js', contents: await bundleWorker() }],
            compatibilityDate: '2026-07-01',
            outboundService: internet
        })
    }, 60_000)

    afterAll(() => mf?.dispose())

    const call = async (url: string, init?: Record<string, unknown>) => {
        const response = await mf.dispatchFetch('https://worker.test/', {
            method: 'POST',
            body: JSON.stringify({ url, init })
        })

        return (await response.json()) as {
            status?: number
            body?: string
            error?: { code: string; message: string; sentToProvider: string }
        }
    }

    it('fetches a public host', async () => {
        expect(await call('https://api.example.com/ok')).toEqual({
            status: 200,
            body: 'hello from api.example.com'
        })
    })

    it.each([
        ['an IPv4-mapped loopback literal', 'https://[::ffff:127.0.0.1]/'],
        ['a decimal loopback literal', 'https://2130706433/'],
        ['the metadata address', 'http://169.254.169.254/latest'],
        ['a metadata host name', 'https://metadata.google.internal/'],
        ['userinfo', 'https://evil@api.example.com/ok'],
        ['plain http', 'http://api.example.com/ok']
    ])('refuses %s without sending anything', async (_, url) => {
        outbound.length = 0

        expect((await call(url)).error).toMatchObject({ code: 'egress_blocked', sentToProvider: 'no' })
        expect(outbound).toEqual([])
    })

    it.each([
        ['the metadata service', '/to-metadata'],
        ['a loopback literal', '/to-loopback']
    ])('checks redirects itself and refuses one to %s', async (_, path) => {
        outbound.length = 0

        expect((await call(`https://api.example.com${path}`)).error).toMatchObject({
            code: 'egress_blocked',
            sentToProvider: 'yes'
        })
        expect(outbound).toHaveLength(1)
    })

    it('stops after 3 redirects', async () => {
        expect((await call('https://api.example.com/chain0')).error?.message).toContain('more than 3 times')
    })

    it('drops Authorization when a redirect leaves the origin', async () => {
        outbound.length = 0

        expect(
            await call('https://api.example.com/to-other', { headers: { authorization: 'Bearer t' } })
        ).toMatchObject({
            status: 200
        })
        expect(outbound.map((hop) => hop.authorization)).toEqual(['Bearer t', null])
    })

    it('caps a response while reading it', async () => {
        expect((await call('https://api.example.com/large')).error).toMatchObject({
            code: 'response_too_large',
            sentToProvider: 'yes'
        })
    })
})
