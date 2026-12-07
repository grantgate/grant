// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { createApp } from './app.ts'

const app = createApp({ version: '0.0.0-test', baseUrl: 'http://localhost:8080' })

describe('server routes', () => {
    it('answers liveness', async () => {
        const response = await app.request('/healthz')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
    })

    it('serves runtime config for the SPA', async () => {
        const response = await app.request('/api/v1/meta')

        expect(await response.json()).toMatchObject({ version: '0.0.0-test', edition: 'node' })
    })
})
