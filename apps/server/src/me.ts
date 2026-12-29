// SPDX-License-Identifier: Apache-2.0
// The signed-in person (09 §13.1): who they are and which organizations they belong to.

import type { Auth } from '@grantgate/auth'
import { actsForAnother, type Permission, permissionsOfOrgRole } from '@grantgate/auth'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import { passHeaders } from './headers.ts'
import * as api from './me.docs.ts'
import { sessionChanged, workingOrganization } from './org-access.ts'
import { problem } from './problem.ts'

const activeBody = z.strictObject({ organizationId: z.string().max(100) })

export function meRoutes(
    auth: Pick<Auth, 'getSession' | 'organizations' | 'memberRole' | 'setActiveOrganization'>
): Hono {
    const app = new Hono()

    // The organization the dashboard works in (09 §13.1, D-09.7): one the person is a member of.
    app.post('/active-org', describe(api.chooseOrganization, activeBody))
    app.post(
        '/active-org',
        bodyLimit({
            maxSize: 1024,
            onError: (c) =>
                problem(c, {
                    status: 413,
                    code: 'request.too_large',
                    title: 'Body too large',
                    detail: 'Send only {"organizationId": "…"}.'
                })
        }),
        async (c) => {
            const { session, headers } = await auth.getSession(c.req.raw.headers)
            passHeaders(c, headers)

            if (!session) {
                return problem(c, {
                    status: 401,
                    code: 'auth.unauthenticated',
                    title: 'Not signed in',
                    detail: 'Sign in to continue.'
                })
            }

            // Another tab may have signed someone else in: the choice is not theirs.
            if (actsForAnother(c.req.raw.headers, session.user.id)) return sessionChanged(c)

            const body = await readBody(c, activeBody)

            if (!body.ok) {
                return problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    title: 'Invalid request',
                    detail: 'Send {"organizationId": "…"}.',
                    errors: body.issues
                })
            }

            // Ids are lowercase; an uppercase one is the same id on every dialect (12 D-12.28).
            const organizationId = body.value.organizationId.toLowerCase()

            if ((await auth.memberRole(session.user.id, organizationId)) === null) {
                return problem(c, {
                    status: 404,
                    code: 'not_found',
                    title: 'Organization not found',
                    detail: 'You are not a member of that organization.'
                })
            }

            const changed = await auth.setActiveOrganization(c.req.raw.headers, organizationId)

            if (!changed) {
                return problem(c, {
                    status: 401,
                    code: 'auth.unauthenticated',
                    title: 'Not signed in',
                    detail: 'Sign in to continue.'
                })
            }

            passHeaders(c, changed)
            return c.json({ activeOrganizationId: organizationId } satisfies z.infer<typeof api.chosen>)
        }
    )

    app.get('/', describe(api.me))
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
        const working = workingOrganization(session.session.activeOrganizationId, organizations)
        const permissions = working
            ? permissionsOfOrgRole(await auth.memberRole(user.id, working))
            : new Set<Permission>()

        return c.json(
            {
                user: {
                    id: user.id,
                    email: user.email,
                    name: user.name,
                    isInstanceAdmin: user.isInstanceAdmin
                },
                organizations,
                // What the dashboard may offer: decided here, the way every organization route decides.
                workingOrganizationId: working,
                permissions: [...permissions],
                activeOrganizationId: session.session.activeOrganizationId
            } satisfies z.infer<typeof api.signedIn>,
            200
        )
    })

    return app
}
