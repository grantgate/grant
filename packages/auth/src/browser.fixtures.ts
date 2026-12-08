// SPDX-License-Identifier: Apache-2.0
// A minimal browser for tests: a cookie jar per origin, redirects followed across the app and the identity
// provider, and the Origin and Fetch Metadata headers a real browser sends on same-origin requests.

type Handler = (request: Request) => Promise<Response>

export class Browser {
    readonly cookies = new Map<string, Map<string, { value: string; attributes: string }>>()
    readonly setCookieHeaders: string[] = []

    private readonly hosts: Record<string, Handler>
    private readonly appOrigin: string

    constructor(hosts: Record<string, Handler>, appOrigin: string) {
        this.hosts = hosts
        this.appOrigin = appOrigin
    }

    private jar(origin: string) {
        let jar = this.cookies.get(origin)
        if (!jar) {
            jar = new Map()
            this.cookies.set(origin, jar)
        }
        return jar
    }

    cookie(origin: string, name: string) {
        return this.jar(origin).get(name)
    }

    async fetch(input: string, init: RequestInit = {}): Promise<Response> {
        const url = new URL(input)
        const handler = this.hosts[url.origin]
        if (!handler) {
            throw new Error(`No handler for ${url.origin}`)
        }

        const headers = new Headers(init.headers)
        const jar = this.jar(url.origin)
        if (jar.size > 0) {
            headers.set('cookie', [...jar].map(([name, { value }]) => `${name}=${value}`).join('; '))
        }
        if (init.method && init.method !== 'GET') {
            headers.set('origin', url.origin)
            headers.set('sec-fetch-site', 'same-origin')
            headers.set('sec-fetch-mode', 'cors')
        }

        const response = await handler(new Request(url, { ...init, headers, redirect: 'manual' }))

        for (const header of response.headers.getSetCookie()) {
            this.setCookieHeaders.push(header)
            const [pair = '', ...attributes] = header.split(';')
            const index = pair.indexOf('=')
            const name = pair.slice(0, index).trim()
            const value = pair.slice(index + 1).trim()
            const expired = /max-age=0/i.test(header) || value === ''
            if (expired) {
                jar.delete(name)
            } else {
                jar.set(name, { value, attributes: attributes.join(';').trim() })
            }
        }

        return response
    }

    /**
     * GET a URL and follow redirects across hosts. Stops at the first response that is not a redirect, or
     * at an app page outside `/api/`, which the SPA would render.
     */
    async navigate(input: string): Promise<{ url: string; response?: Response }> {
        let url = new URL(input)
        let response = await this.fetch(url.href)

        for (let hop = 0; hop < 10 && response.status >= 300 && response.status < 400; hop++) {
            const location = response.headers.get('location')
            if (!location) {
                break
            }
            url = new URL(location, url)
            if (url.origin === this.appOrigin && !url.pathname.startsWith('/api/')) {
                return { url: url.href }
            }
            response = await this.fetch(url.href)
        }

        return { url: url.href, response }
    }
}
