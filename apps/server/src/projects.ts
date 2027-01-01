// SPDX-License-Identifier: Apache-2.0
// The organization's projects by slug, a page at a time, for anyone in it (.plan/09 §13): what the dashboard
// lists and picks from. Creating one makes an empty project: its configuration is a draft to write and
// publish (09 §13.3), and a member who creates one becomes its project_admin (12 §12.3 P2). Importing an
// export is in project-import.ts.
// One project is read by anyone in the organization. Its name can be changed here only until something is
// published: from then it is the one the configuration gives it (10 §7.1). Archiving keeps everything and
// starts nothing new.

import { label, slug } from '@grantgate/config-model'
import type { Clock, IdGenerator } from '@grantgate/core'
import { type ConfigStore, isSlugClash, type ProjectRow } from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import { type Caller, type ClientIp, callerOf } from './client-ip.ts'
import {
    forbidden,
    inProject,
    type OrgAuth,
    orgAccess,
    type ProjectRoles,
    removedMeanwhile
} from './org-access.ts'
import { cursorText, readPage, writeCursor } from './paging.ts'
import { problem } from './problem.ts'
import * as api from './projects.docs.ts'

export type ProjectEvent = {
    type: 'project.created' | 'project.renamed' | 'project.archived' | 'project.restored'
    projectId: string
    orgId: string
    actor: string
    /** Renamed: the name it now has. */
    name?: string
} & Caller

export interface ProjectRouteOptions {
    auth: OrgAuth
    projects: Pick<
        ConfigStore,
        'listProjects' | 'createProject' | 'findProject' | 'renameProject' | 'setProjectArchived'
    >
    /** The caller's roles in a project, which add to what their organization role allows (12 §12.4). */
    roles: ProjectRoles
    clock: Clock
    ids: IdGenerator
    /** GRANT_TRUST_PROXY's address of the caller, kept with each event. */
    clientIp: ClientIp
    onEvent?: (event: ProjectEvent) => void
}

/** The slug and name a published document can later change (03 §5): the same rules apply here. */
const createBody = z.strictObject({ slug, name: label })
/** One change at a time. */
const changeBody = z.union([z.strictObject({ name: label }), z.strictObject({ archived: z.boolean() })])

const smallBody = (answer: { title: string; detail: string; words: Words }) =>
    bodyLimit({
        maxSize: 4 * 1024,
        onError: (c) => problem(c, { status: 413, code: 'request.too_large', ...answer })
    })

const TOO_LARGE = 'Body too large'

const detailOf = ({ id, slug, name, archived, publishedRevisionId }: ProjectRow) =>
    ({ id, slug, name, archived, publishedRevisionId }) satisfies z.infer<typeof api.projectDetail>

export function projectRoutes({
    auth,
    projects,
    roles,
    clock,
    ids,
    clientIp,
    onEvent
}: ProjectRouteOptions): Hono {
    const app = new Hono()

    /** The project of the caller's organization the path names, or the answer to send instead. */
    async function found(c: Context) {
        const allowed = await orgAccess(c, auth)
        if (!allowed.ok) return allowed
        const ref = c.req.param('project') ?? ''
        const project = await projects.findProject(allowed.access.orgId, ref)

        return project
            ? { ok: true as const, access: allowed.access, project }
            : {
                  ok: false as const,
                  response: problem(c, {
                      status: 404,
                      code: 'not_found',
                      ...said('not_found.config_project', {
                          params: { ref },
                          title: 'Project not found',
                          detail: `There is no project ${ref} in this organization.`
                      })
                  })
              }
    }

    /** The same, for a caller who may configure the project. */
    async function configurable(c: Context) {
        const project = await found(c)
        if (!project.ok) return project
        const access = await inProject(project.access, roles, project.project.id, clock.now())

        if (access.permissions.has('project.configure')) return project

        const { detail, words } = said('auth.forbidden.configure_project', {
            params: { project: project.project.slug },
            title: 'Needs project.configure',
            detail: `Your roles in this organization and in project ${project.project.slug} cannot change it. Ask a project admin for the builder role.`
        })

        return { ok: false as const, response: forbidden(c, 'project.configure', detail, words) }
    }

    app.post('/', describe(api.createProject, createBody))
    const newBody = said('request.too_large.project_new', {
        title: TOO_LARGE,
        detail: 'Send only {"slug": "…", "name": "…"}.'
    })

    app.post('/', smallBody(newBody), async (c) => {
        const allowed = await orgAccess(c, auth)

        if (!allowed.ok) {
            return allowed.response
        }

        const { orgId, permissions, session } = allowed.access

        if (!permissions.has('project.create')) {
            const { detail, words } = said('auth.forbidden.create_project', {
                title: 'Needs project.create',
                detail: 'Your role in this organization cannot create projects.'
            })

            return forbidden(c, 'project.create', detail, words)
        }

        const body = await readBody(c, createBody)

        if (!body.ok) {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                ...said('validation.failed.project', {
                    title: 'The project is not valid',
                    detail: 'The slug is lowercase letters, digits and dashes (such as web-app), and the name is 1 to 60 characters on one line.'
                }),
                errors: body.issues
            })
        }

        const id = ids.next()
        // A member who creates a project runs it (12 §12.3 P2); owners and admins already run every one.
        const admin = permissions.has('project.access.manage')
            ? undefined
            : { bindingId: ids.next(), userId: session.user.id }

        try {
            const made = await projects.createProject({
                id,
                orgId,
                ...body.value,
                now: clock.now(),
                createdBy: session.user.id,
                ...(admin && { admin })
            })
            // Their body may have arrived long after they were checked.
            if (!made) return removedMeanwhile(c)
        } catch (error) {
            if (isSlugClash(error)) {
                return problem(c, {
                    status: 409,
                    code: 'project.slug_taken',
                    ...said('project.slug_taken.create', {
                        params: { slug: body.value.slug },
                        title: 'Slug taken',
                        detail: `This organization already has a project ${body.value.slug}. Choose another slug.`
                    })
                })
            }

            throw error
        }

        onEvent?.({
            type: 'project.created',
            projectId: id,
            orgId,
            actor: `user:${session.user.id}`,
            ...callerOf(c, clientIp)
        })
        const answer: z.infer<typeof api.project> = { id, ...body.value }

        return c.json(answer, 201)
    })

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
            items: items.map(({ id, slug, name, archived }) => ({ id, slug, name, archived })),
            nextCursor: rows.length > page.limit && last ? writeCursor([last.slug]) : null
        } satisfies z.infer<typeof api.projectPage>)
    })

    app.get('/:project', describe(api.getProject))
    app.get('/:project', async (c) => {
        const read = await found(c)

        return read.ok ? c.json(detailOf(read.project)) : read.response
    })

    app.patch('/:project', describe(api.changeProject, changeBody))
    const changeAsked = said('request.too_large.project_change', {
        title: TOO_LARGE,
        detail: 'Send only {"name": "…"} or {"archived": true}.'
    })

    app.patch('/:project', smallBody(changeAsked), async (c) => {
        const before = await configurable(c)
        if (!before.ok) return before.response
        const body = await readBody(c, changeBody)

        if (!body.ok) {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                ...said('validation.failed.project_change', {
                    title: 'The change is not valid',
                    detail: 'Send {"name": "…"} (1 to 60 characters on one line), or {"archived": true} or {"archived": false}, one at a time. The slug does not change.'
                }),
                errors: body.issues
            })
        }

        // Asked again: a slow body leaves time to lose the role, or for a configuration to be published.
        const now = await configurable(c)
        if (!now.ok) return now.response
        const { access, project } = now
        const actor = `user:${access.session.user.id}`
        const told = {
            projectId: project.id,
            orgId: access.orgId,
            actor,
            ...callerOf(c, clientIp)
        }

        if ('archived' in body.value) {
            const { archived } = body.value
            const changed = await projects.setProjectArchived(
                access.orgId,
                project.id,
                archived,
                clock.now(),
                ids.next()
            )

            // Already so, or changed by someone else just now: the answer is the same, and nothing to record.
            if (changed) onEvent?.({ type: archived ? 'project.archived' : 'project.restored', ...told })

            return c.json(detailOf({ ...project, archived }))
        }

        const renamed = await projects.renameProject(access.orgId, project.id, body.value.name, clock.now())

        if (!renamed) {
            return problem(c, {
                status: 409,
                code: 'project.name_from_config',
                ...said('project.name_from_config', {
                    params: { project: project.slug },
                    title: 'The configuration names this project',
                    detail: `Project ${project.slug} is published, so its name is the one its configuration gives it. Change project.name in the draft and publish it.`
                })
            })
        }

        onEvent?.({ type: 'project.renamed', ...told, name: body.value.name })

        return c.json(detailOf({ ...project, name: body.value.name }))
    })

    return app
}
