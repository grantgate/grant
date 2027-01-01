// SPDX-License-Identifier: Apache-2.0
// Who holds which roles in a project (.plan/12 §12.1–§12.4, 09 §13): project admins and the organization's
// owners and admins give members project roles, for good or until a date at most 30 days away (12 §14.4), and
// take them back. Access is live data (D-17), not part of the configuration document. Anyone in the
// organization may ask what they themselves may do in a project, so the dashboard shows only what works.

import { isFresh, permissionsOfProjectRoles } from '@grantgate/auth'
import { PROJECT_ROLES, type ProjectRole } from '@grantgate/config-model'
import type { Clock, IdGenerator } from '@grantgate/core'
import type {
    ConfigStore,
    ProjectAccessPerson,
    ProjectRoleStore,
    ProjectRow,
    RoleBindingRow
} from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import { type Caller, type ClientIp, callerOf } from './client-ip.ts'
import { emailAddress, MAX_EMAIL } from './email-address.ts'
import {
    forbidden,
    inProject,
    type OrgAccess,
    type OrgAuth,
    orgAccess,
    stepUpRefusal,
    wordedStepUp
} from './org-access.ts'
import { problem } from './problem.ts'
import * as api from './project-access.docs.ts'
import { UNSTORABLE } from './unstorable.ts'

export type ProjectAccessEvent = {
    type: 'project.role.changed'
    orgId: string
    projectId: string
    userId: string
    /** Every role the user held in the project before: empty when they held none. */
    before: readonly ProjectRole[]
    /** Every role the user holds in the project afterwards: empty when they were all taken back. */
    roles: readonly ProjectRole[]
    expiresAt: string | null
    actor: string
} & Caller

export interface ProjectAccessOptions {
    auth: OrgAuth
    store: Pick<ConfigStore, 'findProject'> &
        Pick<
            ProjectRoleStore,
            | 'projectRolesOf'
            | 'listProjectRoles'
            | 'setProjectRoles'
            | 'memberByEmail'
            | 'listProjectAccessPeople'
        >
    clock: Clock
    ids: IdGenerator
    /** GRANT_TRUST_PROXY's address of the caller, kept with each event. */
    clientIp: ClientIp
    onEvent?: (event: ProjectAccessEvent) => void
}

/** A temporary binding lasts at most this long (12 §14.4, D-12.5). */
export const MAX_BINDING_MS = 30 * 24 * 60 * 60 * 1000

const grantBody = z.strictObject({
    roles: z
        .array(z.enum(PROJECT_ROLES))
        .min(1)
        .max(PROJECT_ROLES.length)
        .refine((roles) => new Set(roles).size === roles.length, 'Name each role once.'),
    expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
    onlyNew: z
        .boolean()
        .optional()
        .describe(
            'Give the roles only if the person holds none in the project; otherwise 409 access.changed, with nothing written.'
        )
})

const GRANT_HINT = `Send {"roles": [...]} with one or more of ${PROJECT_ROLES.join(', ')}, and optionally "expiresAt" (an ISO 8601 time at most 30 days away, or null for no end) and "onlyNew": true (refused if they hold roles already).`

/** One entry per user: their roles were written together, so they share an end and an author. */
export function byUser(rows: readonly RoleBindingRow[], people: ReadonlyMap<string, ProjectAccessPerson>) {
    const users = new Map<
        string,
        {
            userId: string
            name: string | null
            email: string | null
            roles: ProjectRole[]
            expiresAt: string | null
            grantedBy: string | null
            grantedByName: string | null
            grantedAt: string
        }
    >()

    for (const row of rows) {
        const entry = users.get(row.userId)

        if (entry) {
            entry.roles.push(row.role)
            continue
        }

        const person = people.get(row.userId.toLowerCase())
        const granter = row.createdBy === null ? undefined : people.get(row.createdBy.toLowerCase())

        users.set(row.userId, {
            userId: row.userId,
            name: person?.name ?? null,
            email: person?.email ?? null,
            roles: [row.role],
            expiresAt: row.expiresAt?.toISOString() ?? null,
            grantedBy: row.createdBy,
            grantedByName: granter?.name ?? null,
            grantedAt: row.createdAt.toISOString()
        })
    }

    return [...users.values()]
}

export function projectAccessRoutes(options: ProjectAccessOptions): Hono {
    const { auth, store, clock, ids, clientIp, onEvent } = options
    const app = new Hono()

    /** The caller, the project they name, and their access in it; `manage` also requires project.access.manage. */
    async function projectFor(
        c: Context,
        manage: boolean
    ): Promise<{ ok: true; access: OrgAccess; project: ProjectRow } | { ok: false; response: Response }> {
        const allowed = await orgAccess(c, auth)

        if (!allowed.ok) {
            return allowed
        }

        const ref = c.req.param('project') ?? ''
        const project = await store.findProject(allowed.access.orgId, ref)

        if (!project) {
            return {
                ok: false,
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

        const access = await inProject(allowed.access, store, project.id, clock.now())

        if (manage && !access.permissions.has('project.access.manage')) {
            const { detail, words } = said('auth.forbidden.access', {
                params: { project: project.slug },
                title: 'Needs project.access.manage',
                detail: `Only project admins of ${project.slug} and the organization's owners and admins can see and change who holds roles in it.`
            })
            return { ok: false, response: forbidden(c, 'project.access.manage', detail, words) }
        }

        return { ok: true, access, project }
    }

    /** The accounts of these users, by lower-cased id: what the access answers name people with. */
    async function peopleById(ids: readonly string[]) {
        const people = await store.listProjectAccessPeople(ids)

        return new Map(people.map((person) => [person.userId.toLowerCase(), person]))
    }

    /** The person's project_admin binding in force, where they are one until `expiresAt` or longer. */
    async function adminAlready(
        { orgId }: OrgAccess,
        projectId: string,
        userId: string,
        expiresAt: Date | null
    ) {
        const rows = await store.listProjectRoles({ orgId }, projectId, clock.now())
        const held = rows.find((row) => row.userId === userId && row.role === 'project_admin')
        const covers =
            held && (held.expiresAt === null || (expiresAt !== null && expiresAt <= held.expiresAt))

        return covers ? held : undefined
    }

    app.get('/:project/me', describe(api.myAccess))
    app.get('/:project/me', async (c) => {
        const found = await projectFor(c, false)

        if (!found.ok) {
            return found.response
        }

        const { access, project } = found
        const roles = await store.projectRolesOf(
            { orgId: access.orgId },
            project.id,
            access.session.user.id,
            clock.now()
        )

        return c.json({
            projectId: project.id,
            roles,
            permissions: [...access.permissions]
        } satisfies z.infer<typeof api.mine>)
    })

    app.get('/:project/access', describe(api.listAccess))
    app.get('/:project/access', async (c) => {
        const found = await projectFor(c, true)

        if (!found.ok) {
            return found.response
        }

        const rows = await store.listProjectRoles(
            { orgId: found.access.orgId },
            found.project.id,
            clock.now()
        )
        const ids = new Set<string>()
        for (const row of rows) {
            ids.add(row.userId)
            if (row.createdBy !== null) ids.add(row.createdBy)
        }
        const people = await peopleById([...ids])

        return c.json({ items: byUser(rows, people) } satisfies z.infer<typeof api.holders>)
    })

    app.get('/:project/access/people', describe(api.findPerson))
    app.get('/:project/access/people', async (c) => {
        // An address lookup is for no cache, whoever answers it.
        c.header('cache-control', 'no-store')
        const found = await projectFor(c, true)

        if (!found.ok) {
            return found.response
        }

        const refuseEmail = (issue: { message: string; words: Words }) =>
            problem(c, {
                status: 422,
                code: 'validation.failed',
                ...said('validation.failed.email', {
                    title: 'Invalid email',
                    detail: 'Send ?email=<address> once, with one email address.'
                }),
                errors: [{ pointer: '/email', code: 'invalid', ...issue }]
            })
        const [value, ...more] = c.req.queries('email') ?? []

        if (more.length > 0) {
            const message = 'Given more than once: send it once.'
            return refuseEmail(said('validation.email_repeated', { message }))
        }
        if (value === undefined) {
            return refuseEmail(said('validation.email_missing', { message: 'An email address is required.' }))
        }
        if (value.length > MAX_EMAIL) {
            const message = `Too long: an email address has at most ${MAX_EMAIL} characters.`
            return refuseEmail(said('validation.email_long', { params: { max: MAX_EMAIL }, message }))
        }
        if (UNSTORABLE.test(value) || !emailAddress.safeParse(value).success) {
            const message = 'Not an email address: write it whole, such as name@example.com.'
            return refuseEmail(said('validation.email_invalid', { message }))
        }

        const person = await store.memberByEmail({ orgId: found.access.orgId }, value)

        if (!person) {
            return problem(c, {
                status: 404,
                code: 'access.not_a_member',
                ...said('access.not_a_member.lookup', {
                    title: 'Not a member',
                    detail: 'No member of this organization has that email address.',
                    hint: 'Ask an owner or admin of the organization to invite them.'
                })
            })
        }

        return c.json({
            userId: person.userId,
            name: person.name,
            email: person.email
        } satisfies z.infer<typeof api.person>)
    })

    app.put('/:project/access/:userId', describe(api.grantAccess, grantBody))
    app.put(
        '/:project/access/:userId',
        bodyLimit({
            maxSize: 4 * 1024,
            onError: (c) =>
                problem(c, {
                    status: 413,
                    code: 'request.too_large',
                    ...said('request.too_large.access', {
                        params: { roles: [...PROJECT_ROLES] },
                        title: 'Body too large',
                        detail: GRANT_HINT
                    })
                })
        }),
        async (c) => {
            const asked = await projectFor(c, true)

            if (!asked.ok) {
                return asked.response
            }

            // An id is the same person in any case, and is kept as accounts are written.
            const userId = c.req.param('userId').toLowerCase()
            const body = await readBody(c, grantBody)

            if (!body.ok) {
                return problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    ...said('validation.failed.access_roles', {
                        params: { roles: [...PROJECT_ROLES] },
                        title: 'Invalid roles',
                        detail: GRANT_HINT
                    }),
                    errors: body.issues
                })
            }

            // The caller again, once the body has arrived: their session and their rights may have changed.
            const found = await projectFor(c, true)

            if (!found.ok) {
                return found.response
            }

            const { access, project } = found
            const now = clock.now()
            const expiresAt = body.value.expiresAt ? new Date(body.value.expiresAt) : null

            if (expiresAt && (expiresAt <= now || expiresAt.getTime() - now.getTime() > MAX_BINDING_MS)) {
                return problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    ...said('validation.failed.access_end', {
                        title: 'Invalid end',
                        detail: 'Roles given for a while end in the future, at most 30 days from now.',
                        hint: 'Choose an earlier end, or send "expiresAt": null to give the roles until they are taken back.'
                    }),
                    errors: [
                        {
                            pointer: '/expiresAt',
                            code: 'out_of_range',
                            ...said('validation.access_end_range', {
                                message: 'Between now and 30 days from now.'
                            })
                        }
                    ]
                })
            }

            const notAMember = () =>
                problem(c, {
                    status: 422,
                    code: 'access.not_a_member',
                    ...said('access.not_a_member.grant', {
                        params: { user: userId },
                        title: 'Not a member',
                        detail: `User ${userId} is not a member of this organization, so they cannot hold roles in its projects.`,
                        hint: 'Invite them to the organization first.'
                    })
                })

            if ((await auth.memberRole(userId, access.orgId)) === null) {
                return notAMember()
            }

            // Sorted as the store returns them, so the answer reads the same as a later GET.
            const roles = [...body.value.roles].sort()

            // 12 §6.1: making a project admin needs a passkey confirmation. Anything less needs none.
            let stillAdminUntil: Date | null | undefined
            if (roles.includes('project_admin') && !isFresh(access.session, clock.now())) {
                const held = await adminAlready(access, project.id, userId, expiresAt)
                if (!held) {
                    const caller = access.session.user.id
                    const what = 'Making someone a project admin'

                    const then = 'send the request again'
                    const refusal = await stepUpRefusal(auth, caller, what, then, true, 'admin')

                    return problem(c, wordedStepUp(refusal, 'admin'))
                }
                // Let through on what they hold: the write is made only while they still hold it.
                stillAdminUntil = held.expiresAt
            }

            // Read before the write: a failed read must not answer an error for roles that were stored.
            const people = await peopleById([userId, access.session.user.id])
            const person = people.get(userId)
            const granter = people.get(access.session.user.id.toLowerCase())

            const result = await store.setProjectRoles(
                { orgId: access.orgId },
                {
                    projectId: project.id,
                    userId,
                    roles,
                    expiresAt,
                    ids: roles.map(() => ids.next()),
                    by: access.session.user.id,
                    now,
                    onlyMember: true,
                    ...(body.value.onlyNew && { onlyNew: true }),
                    ...(stillAdminUntil !== undefined && { stillAdminUntil })
                }
            )
            if (!result.written) {
                // What was judged has changed since: they may be no member by now.
                if ((await auth.memberRole(userId, access.orgId)) === null) return notAMember()

                const params = { user: userId, project: project.slug }
                const title = 'Their roles changed'

                return problem(c, {
                    status: 409,
                    code: 'access.changed',
                    ...(body.value.onlyNew
                        ? said('access.changed.only_new', {
                              params,
                              title,
                              detail: `User ${userId} holds roles in project ${project.slug} already, so nothing was written. Look at them, then send the request without onlyNew to replace them.`
                          })
                        : said('access.changed.meanwhile', {
                              params,
                              title,
                              detail: `The roles of user ${userId} in project ${project.slug} changed while the request ran, so nothing was written. Look at them again, then send the request again.`
                          }))
                })
            }
            if (result.changed)
                onEvent?.({
                    type: 'project.role.changed',
                    orgId: access.orgId,
                    projectId: project.id,
                    userId,
                    before: result.before,
                    roles,
                    expiresAt: expiresAt?.toISOString() ?? null,
                    actor: `user:${access.session.user.id}`,
                    ...callerOf(c, clientIp)
                })

            return c.json({
                userId,
                name: person?.name ?? null,
                email: person?.email ?? null,
                roles,
                permissions: [...permissionsOfProjectRoles(roles)],
                expiresAt: expiresAt?.toISOString() ?? null,
                grantedBy: access.session.user.id,
                grantedByName: granter?.name ?? null,
                grantedAt: now.toISOString()
            } satisfies z.infer<typeof api.granted>)
        }
    )

    app.delete('/:project/access/:userId', describe(api.revokeAccess))
    app.delete('/:project/access/:userId', async (c) => {
        const found = await projectFor(c, true)

        if (!found.ok) {
            return found.response
        }

        const { access, project } = found
        const now = clock.now()
        const rolesOf = (id: string) => store.projectRolesOf({ orgId: access.orgId }, project.id, id, now)
        // As written where that holds roles, so that a row stored with capitals can still be taken away.
        const written = c.req.param('userId')
        const nothingHeld = () =>
            problem(c, {
                status: 404,
                code: 'not_found',
                ...said('not_found.roles', {
                    params: { user: written, project: project.slug },
                    title: 'No roles to take back',
                    detail: `User ${written} holds no roles in project ${project.slug}, so nothing was changed.`
                })
            })
        // Postgres takes no such text, and no role is held under it.
        if (UNSTORABLE.test(written)) return nothingHeld()
        const userId = (await rolesOf(written)).length > 0 ? written : written.toLowerCase()
        const result = await store.setProjectRoles(
            { orgId: access.orgId },
            {
                projectId: project.id,
                userId,
                roles: [],
                expiresAt: null,
                ids: [],
                by: access.session.user.id,
                now
            }
        )

        if (!result.changed) return nothingHeld()
        onEvent?.({
            type: 'project.role.changed',
            orgId: access.orgId,
            projectId: project.id,
            userId,
            before: result.before,
            roles: [],
            expiresAt: null,
            actor: `user:${access.session.user.id}`,
            ...callerOf(c, clientIp)
        })

        return c.body(null, 204)
    })

    return app
}
