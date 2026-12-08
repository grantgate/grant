// SPDX-License-Identifier: Apache-2.0
// HTTP routes. Composition of adapters into core ports happens in main.ts (09 §5.1).

import { SCHEMA_VERSION } from '@grantgate/config-model'
import type { CallbackPorts } from '@grantgate/core'
import { Hono } from 'hono'
import { runCallbackRoutes } from './runs.ts'

export interface AppOptions {
    version: string
    baseUrl: string
    /** Run callbacks; absent until the database is wired in (Phase 1). */
    runs?: CallbackPorts
}

export function createApp({ version, baseUrl, runs }: AppOptions): Hono {
    const app = new Hono()

    app.get('/healthz', (c) => c.json({ ok: true }))

    // Phase 1 adds the database and migration checks here (09 §13.1).
    app.get('/readyz', (c) => c.json({ ok: true }))

    // Runtime config for the SPA, so the image never bakes settings in at build time (D-09.9).
    app.get('/api/v1/meta', (c) =>
        c.json({ version, baseUrl, edition: 'node', configSchemaVersion: SCHEMA_VERSION })
    )

    if (runs) {
        app.route('/api/v1/runs', runCallbackRoutes(runs))
    }

    return app
}
