// SPDX-License-Identifier: Apache-2.0
// The organization's projects, for anyone in it (.plan/09 §13): what the dashboard lists and picks from.
// Creating and importing projects comes later.

import type { ConfigStore } from '@grantgate/db'
import { Hono } from 'hono'
import { type OrgAuth, orgAccess } from './org-access.ts'

export function projectRoutes(auth: OrgAuth, projects: Pick<ConfigStore, 'listProjects'>): Hono {
    const app = new Hono()

    app.get('/', async (c) => {
        const allowed = await orgAccess(c, auth)

        if (!allowed.ok) {
            return allowed.response
        }

        const items = await projects.listProjects(allowed.access.orgId)

        return c.json({ items: items.map(({ id, slug, name }) => ({ id, slug, name })) })
    })

    return app
}
