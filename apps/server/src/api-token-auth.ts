// SPDX-License-Identifier: Apache-2.0
// Routes CI calls with a project token (`grant_ci_`, 12 §7): the token is checked before anything else, the
// body included, must carry the permission the route needs, and must belong to the project the route names
// (`/projects/{project}/…`, by id or slug, found in the token's own organization). Personal tokens
// (`grant_pat_`) are not taken until project roles exist to bound them (Phase 2, 12 §7.3).

import type { Permission } from '@grantgate/config-model'
import { type ApiTokenPorts, type ApiTokenRecord, authenticateApiToken, tokenAllows } from '@grantgate/core'
import type { ConfigStore, ProjectRow } from '@grantgate/db'
import type { MiddlewareHandler } from 'hono'
import type { ClientIp } from './client-ip.ts'
import { problem } from './problem.ts'

const BEARER = /^Bearer +(\S+)$/i

export type ApiTokenVariables = { apiToken: ApiTokenRecord; project: ProjectRow }

export interface RequireApiToken {
    ports: ApiTokenPorts
    projects: Pick<ConfigStore, 'findProject'>
    permission: Permission
    clientIp?: ClientIp
    /** The route parameter that names the project. */
    projectParam?: string
}

export function requireApiToken({
    ports,
    projects,
    permission,
    clientIp = () => null,
    projectParam = 'project'
}: RequireApiToken): MiddlewareHandler<{ Variables: ApiTokenVariables }> {
    return async (c, next) => {
        const presented = BEARER.exec(c.req.header('authorization') ?? '')?.[1]

        if (!presented) {
            return problem(
                c,
                {
                    status: 401,
                    code: 'auth.unauthenticated',
                    title: 'API token required',
                    detail: 'Send a project CI token as "Authorization: Bearer grant_ci_…".',
                    hint: 'Create a token for the project in Grant, under API tokens.'
                },
                { 'www-authenticate': 'Bearer' }
            )
        }

        const result = await authenticateApiToken(ports, presented, { ip: clientIp(c), kinds: ['ci'] })

        if (!result.ok) {
            return problem(
                c,
                {
                    status: 401,
                    code: result.error.code,
                    title: 'API token not valid',
                    detail: result.error.message,
                    ...(result.error.hint && { hint: result.error.hint })
                },
                { 'www-authenticate': 'Bearer' }
            )
        }

        const { token } = result

        if (!tokenAllows(token, permission)) {
            return problem(c, {
                status: 403,
                code: 'auth.forbidden',
                title: `Needs ${permission}`,
                detail: `This token cannot ${permission}. Create a token that has it.`,
                permission
            })
        }

        // A token acts for its own project only: any other, in its organization or not, is not found.
        const ref = c.req.param(projectParam) ?? ''
        const project = ref ? await projects.findProject(token.orgId, ref) : undefined

        if (!project || project.id !== token.projectId) {
            return problem(c, {
                status: 404,
                code: 'not_found',
                title: 'Project not found',
                detail: `This token has no project ${ref || '(none named)'}.`,
                hint: 'Use the id or slug of the project the token was created for.'
            })
        }

        c.set('apiToken', token)
        c.set('project', project)
        await next()
    }
}
