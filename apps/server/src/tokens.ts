// SPDX-License-Identifier: Apache-2.0
// Managing API tokens from the dashboard (.plan/09 §13, 12 §7, D-12.27). Only people with `token.manage` in
// the organization (its owners and admins, until project roles arrive) create, list and revoke them. A new
// token is shown once, in the response that creates it.

import { type ApiTokenPorts, type ApiTokenRecord, type IdGenerator, issueCiToken } from '@grantgate/core'
import type { ConfigStore } from '@grantgate/db'
import { said } from '@grantgate/words'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import { type Caller, type ClientIp, callerOf } from './client-ip.ts'
import { forbidden, type OrgAuth, orgAccess } from './org-access.ts'
import { cursorTime, cursorUuid, readPage, writeCursor } from './paging.ts'
import { problem } from './problem.ts'
import * as api from './tokens.docs.ts'

export type TokenEvent = {
    type: 'token.created' | 'token.revoked'
    tokenId: string
    orgId: string
    actor: string
    /** Created: what the token may do, and the project it acts for. */
    scopes?: readonly string[]
    projectId?: string | null
} & Caller

export interface TokenRouteOptions {
    auth: OrgAuth
    ports: ApiTokenPorts & { ids: IdGenerator }
    projects: Pick<ConfigStore, 'findProject'>
    /** GRANT_TRUST_PROXY's address of the caller, kept with each event. */
    clientIp: ClientIp
    onEvent?: (event: TokenEvent) => void
}

/** What the dashboard shows of a token: never its hash. */
export const tokenView = (token: ApiTokenRecord) => ({
    id: token.id,
    kind: token.kind,
    projectId: token.projectId,
    name: token.name,
    display: `${token.prefix}…${token.last4}`,
    scopes: token.scopes,
    expiresAt: token.expiresAt.toISOString(),
    lastUsedAt: token.lastUsedAt?.toISOString() ?? null,
    lastUsedIp: token.lastUsedIp,
    revokedAt: token.revokedAt?.toISOString() ?? null,
    createdBy: token.createdBy,
    createdAt: token.createdAt.toISOString()
})

const createBody = z.strictObject({
    project: z.string().min(1).max(200),
    name: z.string().max(1000),
    scopes: z.array(z.string().max(100)).max(20).optional(),
    expiresInDays: z.number().optional()
})

/** Revoked and expired tokens stay listed this long, then drop off the page (12 D-12.28). */
export const KEEP_LISTED_MS = 30 * 24 * 60 * 60 * 1000
const notAllowed = (c: Context) => {
    const { detail, words } = said('auth.forbidden.tokens', {
        title: 'Needs token.manage',
        detail: 'Only owners and admins of the organization can manage API tokens.'
    })

    return forbidden(c, 'token.manage', detail, words)
}

export function tokenRoutes(options: TokenRouteOptions): Hono {
    const app = new Hono()
    const projectNotFound = (c: Context, ref: string) =>
        problem(c, {
            status: 404,
            code: 'not_found',
            ...said('not_found.config_project', {
                params: { ref },
                title: 'Project not found',
                detail: `There is no project ${ref} in this organization.`
            })
        })

    app.get('/', describe(api.list))
    app.get('/', async (c) => {
        const allowed = await orgAccess(c, options.auth)

        if (!allowed.ok) {
            return allowed.response
        }

        const { orgId, permissions } = allowed.access

        if (!permissions.has('token.manage')) {
            return notAllowed(c)
        }

        const ref = c.req.query('project')
        const project = ref === undefined ? undefined : await options.projects.findProject(orgId, ref)

        if (ref !== undefined && !project) {
            return projectNotFound(c, ref)
        }

        const page = readPage(c, ([createdAt, id]) => {
            const at = cursorTime(createdAt)
            // A UUID, lowercase: SQLite compares ids as text and Postgres as uuids.
            const after = cursorUuid(id)

            return at && after ? { createdAt: at, id: after } : null
        })

        if (!page.ok) {
            return page.response
        }

        const { limit, after } = page

        // One more than asked, to know whether another page follows.
        const tokens = await options.ports.apiTokens.listApiTokens(
            { orgId },
            {
                ...(project && { projectId: project.id }),
                since: new Date(options.ports.clock.now().getTime() - KEEP_LISTED_MS),
                limit: limit + 1,
                ...(after && { after })
            }
        )
        const items = tokens.slice(0, limit)
        const last = items.at(-1)

        return c.json({
            items: items.map(tokenView),
            nextCursor:
                tokens.length > limit && last ? writeCursor([last.createdAt.toISOString(), last.id]) : null
        } satisfies z.infer<typeof api.tokenPage>)
    })

    app.post('/', describe(api.create, createBody))
    app.post(
        '/',
        bodyLimit({
            maxSize: 8 * 1024,
            onError: (c) =>
                problem(c, {
                    status: 413,
                    code: 'request.too_large',
                    ...said('request.too_large.token', {
                        title: 'Body too large',
                        detail: 'A token request may be at most 8 KB.'
                    })
                })
        }),
        async (c) => {
            const allowed = await orgAccess(c, options.auth)

            if (!allowed.ok) {
                return allowed.response
            }

            const { orgId, permissions, session } = allowed.access

            if (!permissions.has('token.manage')) {
                return notAllowed(c)
            }

            const body = await readBody(c, createBody)

            if (!body.ok) {
                return problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    ...said('validation.failed.token_body', {
                        title: 'Invalid token request',
                        detail: 'Send {"project": "…", "name": "…"}, and optionally "scopes" and "expiresInDays".'
                    }),
                    errors: body.issues
                })
            }

            const project = await options.projects.findProject(orgId, body.value.project)

            if (!project) {
                return projectNotFound(c, body.value.project)
            }

            const issued = await issueCiToken(options.ports, {
                orgId,
                projectId: project.id,
                name: body.value.name,
                scopes: body.value.scopes,
                expiresInDays: body.value.expiresInDays,
                createdBy: session.user.id
            })

            if (!issued.ok) {
                return problem(c, {
                    status: 422,
                    code: issued.error.code,
                    title: 'Invalid token request',
                    detail: issued.error.message,
                    ...(issued.error.words && { words: issued.error.words }),
                    errors: (issued.error.details?.issues ?? []).map((issue) => ({
                        pointer: `/${issue.field}`,
                        code: 'invalid',
                        message: issue.message
                    }))
                })
            }

            options.onEvent?.({
                type: 'token.created',
                tokenId: issued.record.id,
                orgId,
                actor: `user:${session.user.id}`,
                scopes: issued.record.scopes,
                projectId: issued.record.projectId,
                ...callerOf(c, options.clientIp)
            })
            // The only time the token itself leaves the server.
            const answer: z.infer<typeof api.created> = {
                token: issued.token,
                apiToken: tokenView(issued.record)
            }

            return c.json(answer, 201, {
                'cache-control': 'no-store'
            })
        }
    )

    app.delete('/:id', describe(api.revoke))
    app.delete('/:id', async (c) => {
        const allowed = await orgAccess(c, options.auth)

        if (!allowed.ok) {
            return allowed.response
        }

        const { orgId, permissions, session } = allowed.access

        if (!permissions.has('token.manage')) {
            return notAllowed(c)
        }

        // An id typed in capitals is the same token; the audit row keeps it as stored.
        const id = c.req.param('id').toLowerCase()
        const revoked = await options.ports.apiTokens.revokeApiToken({ orgId }, id, options.ports.clock.now())

        if (!revoked) {
            return problem(c, {
                status: 404,
                code: 'not_found',
                ...said('not_found.token', {
                    title: 'Token not found',
                    detail: 'There is no such token in this organization, or it was revoked already.'
                })
            })
        }

        options.onEvent?.({
            type: 'token.revoked',
            tokenId: revoked.id,
            orgId,
            actor: `user:${session.user.id}`,
            projectId: revoked.projectId,
            ...callerOf(c, options.clientIp)
        })
        return c.body(null, 204)
    })

    return app
}
