// SPDX-License-Identifier: Apache-2.0
// Node composition root (09 §3). Serves the API and the built dashboard from one process.

import { existsSync, readFileSync } from 'node:fs'
import { describeAllowlist } from '@grantgate/connector-sdk'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { pino } from 'pino'
import { createApp } from './app.ts'
import { type Config, loadConfig } from './config.ts'

let config: Config

try {
    config = loadConfig(process.env)
} catch (error) {
    // A readable list of what to fix, not a stack trace (09 §16).
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
}

const log = pino({ level: config.GRANT_LOG_LEVEL })
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string
}

const privateAccess = describeAllowlist(config.GRANT_EGRESS_ALLOW_PRIVATE)

if (privateAccess.length > 0) {
    // Operators should see what Grant may reach inside their network (13 §7.3).
    log.warn({ allowPrivate: privateAccess }, 'egress to these private destinations is allowed')
}

const app = createApp({ version, baseUrl: config.GRANT_BASE_URL })

// The dashboard is a static SPA: serve its files, and fall back to index.html for client routes.
const webRoot = process.env.GRANT_WEB_ROOT ?? new URL('../../web/dist', import.meta.url).pathname

if (existsSync(webRoot)) {
    app.use('/*', serveStatic({ root: webRoot }))
    app.get('*', serveStatic({ root: webRoot, path: 'index.html' }))
} else {
    log.warn({ webRoot }, 'dashboard build not found, serving the API only')
}

serve({ fetch: app.fetch, port: config.GRANT_PORT }, ({ port }) => {
    log.info({ port, version }, 'grant listening')
})
