// SPDX-License-Identifier: Apache-2.0
// The organization's projects by slug, a page at a time, for anyone in it (.plan/09 §13): what the dashboard
// lists and picks from.
// Creating and importing projects comes later.

import type { ConfigStore } from '@grantgate/db'
import { Hono } from 'hono'
import { type OrgAuth, orgAccess } from './org-access.ts'
import { cursorText, readPage, writeCursor } from './paging.ts'

export function projectRoutes(auth: OrgAuth, projects: Pick<ConfigStore, 'listProjects'>): Hono {
    const app = new Hono()

    app.get('/', async (c) => {
        const allowed = await orgAccess(c, auth)

        if (!allowed.ok) {
            return allowed.response
        }

        const page = readPage(c, ([slug]) => cursorText(slug))

        if (!page.ok) {
            return page.response
        }

        // One more than asked, to know whether another page follows.
        const rows = await projects.listProjects(allowed.access.orgId, {
            limit: page.limit + 1,
            ...(page.after !== undefined && { after: page.after })
        })
        const items = rows.slice(0, page.limit)
        const last = items.at(-1)

        return c.json({
            items: items.map(({ id, slug, name }) => ({ id, slug, name })),
            nextCursor: rows.length > page.limit && last ? writeCursor([last.slug]) : null
        })
    })

    return app
}
