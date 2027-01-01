// SPDX-License-Identifier: Apache-2.0
// Who is in the organization (12 §12.3): names and addresses, for those who manage it.

import type { Auth } from '@grantgate/auth'
import { said } from '@grantgate/words'
import { Hono } from 'hono'
import type { z } from 'zod'
import { describe } from './api-docs.ts'
import * as api from './members.docs.ts'
import { forbidden, type OrgAuth, orgAccess } from './org-access.ts'

export function memberRoutes(options: { auth: OrgAuth & Pick<Auth, 'members'> }): Hono {
    const app = new Hono()

    app.get('/', describe(api.list))
    app.get('/', async (c) => {
        const allowed = await orgAccess(c, options.auth)
        if (!allowed.ok) return allowed.response

        const { orgId, permissions } = allowed.access

        if (!permissions.has('org.manage')) {
            const { detail, words } = said('auth.forbidden.members', {
                title: 'Needs org.manage',
                detail: 'Only owners and admins of the organization can list its members. Ask one of them.'
            })

            return forbidden(c, 'org.manage', detail, words)
        }
        const items = await options.auth.members(orgId)

        return c.json({ items } satisfies z.infer<typeof api.members>)
    })

    return app
}
