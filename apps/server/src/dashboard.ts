// SPDX-License-Identifier: Apache-2.0
// The dashboard is a static SPA: its files, and index.html for the addresses it routes itself.

import { serveStatic } from '@hono/node-server/serve-static'
import type { Hono, MiddlewareHandler } from 'hono'

/**
 * The addresses no page of the dashboard has: the server's own, under /api, /hooks and /internal, and those of
 * files, which are what the build puts under /assets and /licences, a file at the root and a dot file. One
 * that nothing has answered is answered 404: index.html in its place would be taken for the answer of the
 * API, or for the script, the icon or the manifest that was asked for.
 */
const NOT_A_PAGE = /^\/((api|hooks|internal)(\/|$)|(assets|licences)\/|\.|[^/]+\.[a-z0-9]+$)/i

export function serveDashboard(app: Hono, root: string) {
    const page = serveStatic({ root, path: 'index.html' })

    const fallback: MiddlewareHandler = async (c, next) =>
        NOT_A_PAGE.test(c.req.path) ? c.notFound() : page(c, next)

    app.use('/*', serveStatic({ root }))
    app.get('*', fallback)
}
