// SPDX-License-Identifier: Apache-2.0
// A project's own secret values over HTTP, for a person signed in to the dashboard: project admins and
// builders of the project, and the organization's owners and admins. Nothing here returns or records a value.

import { permissionsOfProjectRoles } from '@grantgate/auth'
import type { Clock } from '@grantgate/core'
import type {
    ConfigStore,
    ProjectRoleStore,
    ProjectSecretMeta,
    ProjectSecretStore,
    RunReadStore
} from '@grantgate/db'
import { said } from '@grantgate/words'
import { type Context, Hono } from 'hono'
import type { z } from 'zod'
import { describe } from './api-docs.ts'
import { forbidden, type OrgAuth, orgAccess } from './org-access.ts'
import { problem } from './problem.ts'
import * as api from './project-secrets.docs.ts'

export interface ProjectSecretOptions {
    auth: OrgAuth
    store: Pick<ConfigStore, 'findProject'> &
        Pick<ProjectRoleStore, 'projectRolesOf'> &
        Pick<ProjectSecretStore, 'listProjectSecrets'> &
        Pick<RunReadStore, 'listUserNames'>
    clock: Clock
}

const noProject = (c: Context) =>
    problem(c, {
        status: 404,
        code: 'not_found',
        ...said('not_found.secret_project', {
            title: 'Project not found',
            detail: 'There is no such project in this organization.'
        })
    })

export function projectSecretRoutes(options: ProjectSecretOptions): Hono {
    const { auth, store, clock } = options
    const app = new Hono()

    /** The caller and the project they name, once it is known that they may see and write its secrets. */
    async function writerFor(c: Context) {
        const allowed = await orgAccess(c, auth)

        if (!allowed.ok) {
            return allowed
        }

        const { access } = allowed
        const project = await store.findProject(access.orgId, c.req.param('project') ?? '')

        if (!project) {
            return { ok: false as const, response: noProject(c) }
        }

        const held = await store.projectRolesOf(
            { orgId: access.orgId },
            project.id,
            access.session.user.id,
            clock.now()
        )
        const ofOrganization = access.permissions.has('secret.write')

        if (!ofOrganization && !permissionsOfProjectRoles(held).has('secret.write')) {
            const text = said('auth.forbidden.secrets', {
                title: 'Needs secret.write',
                detail: 'Only project admins and builders of this project, and owners and admins of the organization, can see and change its secrets.'
            })

            return { ok: false as const, response: forbidden(c, 'secret.write', text.detail, text.words) }
        }

        return { ok: true as const, access, project }
    }

    /** What may be shown of values: never one of them. */
    async function views(values: readonly ProjectSecretMeta[]) {
        const writers = [...new Set(values.flatMap((value) => (value.updatedBy ? [value.updatedBy] : [])))]
        const names = new Map((await store.listUserNames(writers)).map(({ id, name }) => [id, name]))

        return values.map((value) => ({
            id: value.id,
            connectionId: value.connectionId,
            name: value.name,
            version: value.version,
            fingerprint: value.fingerprint,
            updatedAt: value.updatedAt.toISOString(),
            updatedBy: value.updatedBy,
            updatedByName: (value.updatedBy && names.get(value.updatedBy)) || null
        }))
    }

    app.get('/:project/secrets', describe(api.list))
    app.get('/:project/secrets', async (c) => {
        const writer = await writerFor(c)

        if (!writer.ok) {
            return writer.response
        }

        const { access, project } = writer
        const kept = await store.listProjectSecrets({ orgId: access.orgId }, project.id)

        c.header('cache-control', 'no-store')
        return c.json({ items: await views(kept) } satisfies z.infer<typeof api.secrets>)
    })

    return app
}
