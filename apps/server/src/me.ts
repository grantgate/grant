// SPDX-License-Identifier: Apache-2.0
// The signed-in person (09 §13.1): who they are and which organizations they belong to.

import type { Auth } from '@grantgate/auth'
import { Hono } from 'hono'
import { passHeaders } from './headers.ts'
import { problem } from './problem.ts'

export function meRoutes(auth: Pick<Auth, 'getSession' | 'organizations'>): Hono {
    const app = new Hono()

    app.get('/', async (c) => {
        const { session, headers } = await auth.getSession(c.req.raw.headers)
        passHeaders(c, headers)

        const organizations = session ? await auth.organizations(c.req.raw.headers) : null

        // No session, or it ended since it was read (signed out in another tab).
        if (!session || !organizations) {
            return problem(c, {
                status: 401,
                code: 'auth.unauthenticated',
                title: 'Not signed in',
                detail: 'Sign in to continue.'
            })
        }

        const { user } = session

        return c.json(
            {
                user: {
                    id: user.id,
                    email: user.email,
                    name: user.name,
                    isInstanceAdmin: user.isInstanceAdmin
                },
                organizations,
                activeOrganizationId: session.session.activeOrganizationId
            },
            200
        )
    })

    return app
}
