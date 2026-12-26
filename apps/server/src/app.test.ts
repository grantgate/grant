// SPDX-License-Identifier: Apache-2.0
import { projectConfigJsonSchemaText } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { probeApp } from './app.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'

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

    it('serves the JSON Schema of the config document to anyone', async () => {
        const response = await app.request('/api/v1/schema/project-config.json')

        expect(response.status).toBe(200)
        expect(response.headers.get('content-type')).toBe('application/schema+json')
        // The docs build holds its file to the same text.
        expect(await response.text()).toBe(projectConfigJsonSchemaText())
    })

    it('answers only the probes for a worker', async () => {
        const worker = probeApp()

        expect((await worker.request('/healthz')).status).toBe(200)
        expect((await worker.request('/readyz')).status).toBe(200)
        expect((await worker.request('/api/v1/meta')).status).toBe(404)
    })
})
