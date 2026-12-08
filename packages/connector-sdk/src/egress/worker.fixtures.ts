// SPDX-License-Identifier: Apache-2.0
// SafeFetch inside workerd, for the Workers edition test: it runs the request the test posts and answers
// with the response or the ConnectorError, as JSON.
import { createFetchTransport } from './fetch-transport.ts'
import { NO_PRIVATE_ACCESS } from './policy.ts'
import { createSafeFetch } from './safe-fetch.ts'

export default {
    async fetch(request: Request): Promise<Response> {
        const { url, init } = (await request.json()) as { url: string; init?: Record<string, unknown> }
        const safeFetch = createSafeFetch({
            transport: createFetchTransport(),
            policy: { privateAccess: NO_PRIVATE_ACCESS },
            version: 'workers'
        })

        try {
            const response = await safeFetch(url, init)

            return Response.json({ status: response.status, body: await response.text() })
        } catch (error) {
            const { code, message, options } = error as { code?: string; message: string; options?: object }

            return Response.json({ error: { code, message, ...options } })
        }
    }
}
