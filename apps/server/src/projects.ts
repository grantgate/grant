// SPDX-License-Identifier: Apache-2.0
// The organization's projects by slug, a page at a time, for anyone in it (.plan/09 §13): what the dashboard
// lists and picks from. Creating one makes an empty project: its configuration is a draft to write and
// publish (09 §13.3), and a member who creates one becomes its project_admin (12 §12.3 P2). Importing an
// export is in project-import.ts.

import { label, slug } from '@grantgate/config-model'
import type { Clock, IdGenerator } from '@grantgate/core'
import { type ConfigStore, isSlugClash } from '@grantgate/db'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import { forbidden, type OrgAuth, orgAccess } from './org-access.ts'
import { cursorText, readPage, writeCursor } from './paging.ts'
import { problem } from './problem.ts'
import * as api from './projects.docs.ts'

export interface ProjectRouteOptions {
    auth: OrgAuth
    projects: Pick<ConfigStore, 'listProjects' | 'createProject'>
    clock: Clock
    ids: IdGenerator
    onEvent?: (event: { type: 'project.created'; projectId: string; orgId: string; actor: string }) => void
}

/** The slug and name a published document can later change (03 §5): the same rules apply here. */
const createBody = z.strictObject({ slug, name: label })

export function projectRoutes({ auth, projects, clock, ids, onEvent }: ProjectRouteOptions): Hono {
    const app = new Hono()

    app.post('/', describe(api.createProject, createBody))
    app.post(
        '/',
        bodyLimit({
            maxSize: 4 * 1024,
            onError: (c) =>
                problem(c, {
                    status: 413,
                    code: 'request.too_large',
                    title: 'Body too large',
                    detail: 'Send only {"slug": "…", "name": "…"}.'
                })
        }),
        async (c) => {
            const allowed = await orgAccess(c, auth)

            if (!allowed.ok) {
                return allowed.response
            }

            const { orgId, permissions, session } = allowed.access

            if (!permissions.has('project.create')) {
                return forbidden(
                    c,
                    'project.create',
                    'Your role in this organization cannot create projects.'
                )
            }

            const body = await readBody(c, createBody)

            if (!body.ok) {
                return problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    title: 'The project is not valid',
                    detail: 'The slug is lowercase letters, digits and dashes (such as web-app), and the name is 1 to 60 characters on one line.',
                    errors: body.issues
                })
            }

            const id = ids.next()
            // A member who creates a project runs it (12 §12.3 P2); owners and admins already run every one.
            const admin = permissions.has('project.access.manage')
                ? undefined
                : { bindingId: ids.next(), userId: session.user.id }

            try {
                await projects.createProject({
                    id,
                    orgId,
                    ...body.value,
                    now: clock.now(),
                    ...(admin && { admin })
                })
            } catch (error) {
                if (isSlugClash(error)) {
                    return problem(c, {
                        status: 409,
                        code: 'project.slug_taken',
                        title: 'Slug taken',
                        detail: `This organization already has a project ${body.value.slug}. Choose another slug.`
                    })
                }

                throw error
            }

            onEvent?.({ type: 'project.created', projectId: id, orgId, actor: `user:${session.user.id}` })
            const answer: z.infer<typeof api.project> = { id, ...body.value }

            return c.json(answer, 201)
        }
    )

    app.get('/', describe(api.listProjects))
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
        } satisfies z.infer<typeof api.projectPage>)
    })

    return app
}
