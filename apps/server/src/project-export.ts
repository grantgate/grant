// SPDX-License-Identifier: Apache-2.0
// Exporting a project's published configuration (03 §21, 04 §17.1, 14 §2.4, 09 D-09.30): the envelope that
// import reads, with a placeholder for every connection and for each value the person chose to leave out.
// A POST, since the choices and a template's metadata travel in the body; nothing is written. What is
// handed out is read back the way import reads it first, so an export Grant gives can always be imported.

import { buildExport, EXPORT_KINDS, LIMITS, parseConfig, readExport, VAR_NAME } from '@grantgate/config-model'
import type { Clock } from '@grantgate/core'
import type { ConfigStore, ProjectRow } from '@grantgate/db'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { readBody } from './body.ts'
import { forbidden, type OrgAuth, orgAccess } from './org-access.ts'
import { problem } from './problem.ts'

export interface ExportRouteOptions {
    auth: OrgAuth
    store: Pick<ConfigStore, 'findProject' | 'getPublished'>
    clock: Clock
    /** This server's version, which the export says it came from. */
    grantVersion: string
}

/** A document has at most 10 sources (03 §6). */
const MAX_SOURCES = 10

/** Room for a template's readme (20,000 characters, each up to 6 bytes as `\uXXXX`) and the rest. */
export const EXPORT_BODY_LIMIT = 160 * 1024

const exportBody = z.strictObject({
    kind: z.enum(EXPORT_KINDS).default('grant.project'),
    choices: z
        .strictObject({
            channelTargets: z.boolean().optional(),
            users: z.boolean().optional(),
            variables: z.array(z.string().regex(VAR_NAME)).max(LIMITS.variables).optional(),
            repos: z.array(z.string().max(40)).max(MAX_SOURCES).optional()
        })
        .default({}),
    // Checked as import checks them, in the export itself: the issues then name `metadata.…` and `docs.…`.
    metadata: z.record(z.string(), z.unknown()).optional(),
    docs: z.record(z.string(), z.unknown()).optional()
})

type Exporting = { Variables: { project: ProjectRow } }

export function exportRoutes(options: ExportRouteOptions): Hono<Exporting> {
    const app = new Hono<Exporting>()

    /** Who may export, and of which project: checked before the body is read (13 §5.5). */
    const authorize: MiddlewareHandler<Exporting> = async (c, next) => {
        const allowed = await orgAccess(c, options.auth)

        if (!allowed.ok) {
            return allowed.response
        }

        const ref = c.req.param('project') ?? ''
        const project = await options.store.findProject(allowed.access.orgId, ref)

        if (!project) {
            return problem(c, {
                status: 404,
                code: 'not_found',
                title: 'Project not found',
                detail: `There is no project ${ref} in this organization.`
            })
        }

        // An export shows the whole configuration, as only those who may change it see it (09 §13.3).
        if (!allowed.access.permissions.has('project.configure')) {
            return forbidden(
                c,
                'project.configure',
                'Your role in this organization cannot see or export project configuration.'
            )
        }

        c.set('project', project)
        await next()
    }

    const tooLarge = bodyLimit({
        maxSize: EXPORT_BODY_LIMIT,
        onError: (c) =>
            problem(c, {
                status: 413,
                code: 'request.too_large',
                title: 'Body too large',
                detail: `An export request can be at most ${EXPORT_BODY_LIMIT / 1024} KB: shorten the template's readme.`
            })
    })

    app.post('/:project/export', authorize, tooLarge, async (c: Context<Exporting>) => {
        const body = await readBody(c, exportBody)

        if (!body.ok) {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                title: 'The export request is not valid',
                detail: 'Fix the fields listed in errors and export again.',
                errors: body.issues
            })
        }

        const project = c.get('project')
        const published = project.publishedRevisionId
            ? await options.store.getPublished(project.id)
            : undefined

        if (!published) {
            return problem(c, {
                status: 409,
                code: 'project.not_published',
                title: 'Project not published',
                detail: `Project ${project.slug} has no published configuration to export.`,
                hint: 'Publish its configuration first: an export is of what is published.'
            })
        }

        // Read as publish reads it: migrated to this version's schema, every default filled in.
        const { config, issues } = parseConfig(published.document)

        if (!config) {
            return problem(c, {
                status: 409,
                code: 'export.invalid',
                title: 'The published configuration cannot be exported',
                detail: 'This version of Grant cannot read the published configuration. Publish it again from a draft, then export.',
                errors: issues
            })
        }

        const { metadata, docs } = body.value
        const built = buildExport(config, {
            kind: body.value.kind,
            grantVersion: options.grantVersion,
            exportedAt: options.clock.now().toISOString(),
            choices: body.value.choices,
            ...(metadata && { metadata: metadata as never }),
            ...(docs && { docs: docs as never })
        })
        // As import will read it: a template without its metadata, or one too many placeholders, is said
        // now rather than when someone tries to import the file.
        const read = readExport(built, { grantVersion: options.grantVersion })
        const errors = read.issues.filter((issue) => issue.severity === 'error')

        if (errors.length > 0) {
            return problem(c, {
                status: 422,
                code: 'export.invalid',
                title: 'This export could not be imported',
                detail: 'Fix what is listed in errors (a template needs its id, name, version and description), then export again.',
                errors
            })
        }

        return c.json(built)
    })

    return app
}
