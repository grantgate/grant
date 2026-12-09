// SPDX-License-Identifier: Apache-2.0
// Managing API tokens from the dashboard (.plan/09 §13, 12 §7, D-12.27). Only people with `token.manage` in
// the organization (its owners and admins, until project roles arrive) create, list and revoke them. A new
// token is shown once, in the response that creates it.

import { type ApiTokenPorts, type ApiTokenRecord, type IdGenerator, issueCiToken } from '@grantgate/core'
import type { ConfigStore } from '@grantgate/db'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { readBody } from './body.ts'
import { forbidden, type OrgAuth, orgAccess } from './org-access.ts'
import { problem } from './problem.ts'

export interface TokenRouteOptions {
    auth: OrgAuth
    ports: ApiTokenPorts & { ids: IdGenerator }
    projects: Pick<ConfigStore, 'findProject'>
    /** `token.created` and `token.revoked`, until the audit log exists. */
    onEvent?: (event: {
        type: 'token.created' | 'token.revoked'
        tokenId: string
        orgId: string
        actor: string
    }) => void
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
const DEFAULT_LIMIT = 50
/** 09 §12: a page holds at most 200. */
const MAX_LIMIT = 200

const writeCursor = (token: ApiTokenRecord) =>
    Buffer.from(JSON.stringify([token.createdAt.toISOString(), token.id])).toString('base64url')

/** The position a cursor names, or null when it is not one Grant gave. */
function readCursor(cursor: string): { createdAt: Date; id: string } | null {
    try {
        const [createdAt, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown[]
        const at = new Date(String(createdAt))

        return typeof id === 'string' && id.length <= 100 && !Number.isNaN(at.getTime())
            ? { createdAt: at, id }
            : null
    } catch {
        return null
    }
}

const NOT_ALLOWED = 'Only owners and admins of the organization can manage API tokens.'

export function tokenRoutes(options: TokenRouteOptions): Hono {
    const app = new Hono()
    const projectNotFound = (c: Parameters<typeof problem>[0], ref: string) =>
        problem(c, {
            status: 404,
            code: 'not_found',
            title: 'Project not found',
            detail: `There is no project ${ref} in this organization.`
        })

    app.get('/', async (c) => {
        const allowed = await orgAccess(c, options.auth)

        if (!allowed.ok) {
            return allowed.response
        }

        const { orgId, permissions } = allowed.access

        if (!permissions.has('token.manage')) {
            return forbidden(c, 'token.manage', NOT_ALLOWED)
        }

        const ref = c.req.query('project')
        const project = ref === undefined ? undefined : await options.projects.findProject(orgId, ref)

        if (ref !== undefined && !project) {
            return projectNotFound(c, ref)
        }

        const limit = Number(c.req.query('limit') ?? DEFAULT_LIMIT)
        const cursor = c.req.query('cursor')
        const after = cursor === undefined ? undefined : readCursor(cursor)

        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT || after === null) {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                title: 'Invalid page',
                detail: `Send limit as a whole number from 1 to ${MAX_LIMIT}, and cursor as the nextCursor of the previous page.`,
                errors: [
                    ...(after === null
                        ? [{ pointer: '/cursor', code: 'invalid', message: 'Not a cursor Grant gave.' }]
                        : []),
                    ...(Number.isInteger(limit) && limit >= 1 && limit <= MAX_LIMIT
                        ? []
                        : [{ pointer: '/limit', code: 'invalid', message: `From 1 to ${MAX_LIMIT}.` }])
                ]
            })
        }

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
            nextCursor: tokens.length > limit && last ? writeCursor(last) : null
        })
    })

    app.post(
        '/',
        bodyLimit({
            maxSize: 8 * 1024,
            onError: (c) =>
                problem(c, {
                    status: 413,
                    code: 'request.too_large',
                    title: 'Body too large',
                    detail: 'A token request may be at most 8 KB.'
                })
        }),
        async (c) => {
            const allowed = await orgAccess(c, options.auth)

            if (!allowed.ok) {
                return allowed.response
            }

            const { orgId, permissions, session } = allowed.access

            if (!permissions.has('token.manage')) {
                return forbidden(c, 'token.manage', NOT_ALLOWED)
            }

            const body = await readBody(c, createBody)

            if (!body.ok) {
                return problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    title: 'Invalid token request',
                    detail: 'Send {"project": "…", "name": "…"}, and optionally "scopes" and "expiresInDays".',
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
                actor: `user:${session.user.id}`
            })
            // The only time the token itself leaves the server.
            return c.json({ token: issued.token, apiToken: tokenView(issued.record) }, 201, {
                'cache-control': 'no-store'
            })
        }
    )

    app.delete('/:id', async (c) => {
        const allowed = await orgAccess(c, options.auth)

        if (!allowed.ok) {
            return allowed.response
        }

        const { orgId, permissions, session } = allowed.access

        if (!permissions.has('token.manage')) {
            return forbidden(c, 'token.manage', NOT_ALLOWED)
        }

        const id = c.req.param('id')

        if (!(await options.ports.apiTokens.revokeApiToken({ orgId }, id, options.ports.clock.now()))) {
            return problem(c, {
                status: 404,
                code: 'not_found',
                title: 'Token not found',
                detail: 'There is no such token in this organization, or it was revoked already.'
            })
        }

        options.onEvent?.({ type: 'token.revoked', tokenId: id, orgId, actor: `user:${session.user.id}` })
        return c.body(null, 204)
    })

    return app
}
