// SPDX-License-Identifier: Apache-2.0
// Importing an export or a template as a new project (03 §21.3, 04 §17.2, 09 D-09.28): first checked, which
// shows its placeholders, secrets and what it would run, then created with the values chosen for its
// placeholders, as a draft that goes through review and publish like any other (04 D-04.8). The file is
// untrusted (13 §5.5): nothing in it is run, and its patterns are only shown.

import {
    bindExport,
    type ConfigIssue,
    label,
    type ProjectConfig,
    type ReadExport,
    readExport,
    slug
} from '@grantgate/config-model'
import { type Clock, type IdGenerator, importRisks } from '@grantgate/core'
import { type ConfigStore, isSlugClash } from '@grantgate/db'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { readBody } from './body.ts'
import { forbidden, type OrgAuth, orgAccess } from './org-access.ts'
import { problem } from './problem.ts'
import { draftView, etagOf, schemaVersionOf, unstorable } from './project-config.ts'

export interface ImportRouteOptions {
    auth: OrgAuth
    store: Pick<ConfigStore, 'createProject' | 'openDraft'>
    clock: Clock
    ids: IdGenerator
    /** This server's version: an export that needs a newer Grant is refused (14 §2.2). */
    grantVersion: string
    onEvent?: (event: { type: 'project.created'; projectId: string; orgId: string; actor: string }) => void
}

/** `GRANT_MAX_BODY_KB` for imports (09 §16): a document of 256 KB, a template's docs, and escaping. */
export const IMPORT_BODY_LIMIT = 4096 * 1024

const envelope = z.record(z.string(), z.unknown())
const checkBody = z.strictObject({ envelope })
const binding = z.union([z.string().max(1000), z.array(z.string().max(1000)).max(100), z.null()])
const importBody = z.strictObject({
    envelope,
    project: z.strictObject({ slug, name: label }),
    bindings: z.record(z.string().max(100), binding).default({}),
    /** The person read what the configuration would run (04 §17.2 step 5): the server does not guess it. */
    reviewedRisks: z.literal(true).optional()
})

const tooLarge = bodyLimit({
    maxSize: IMPORT_BODY_LIMIT,
    onError: (c) =>
        problem(c, {
            status: 413,
            code: 'request.too_large',
            title: 'Export too large',
            detail: `An export is at most ${IMPORT_BODY_LIMIT / 1024 / 1024} MB; its document at most 256 KB.`
        })
})

const split = (issues: ConfigIssue[]) => ({
    errors: issues.filter((issue) => issue.severity === 'error'),
    warnings: issues.filter((issue) => issue.severity === 'warning')
})

/** What the check shows, and what the import repeats when it refuses. */
function summary(read: ReadExport) {
    const config = read.parsed?.config as ProjectConfig | undefined

    return {
        kind: read.envelope?.kind ?? null,
        metadata: read.envelope?.metadata ?? null,
        docs: read.envelope?.docs ?? null,
        project: config ? { slug: config.project.slug, name: config.project.name } : null,
        placeholders: read.placeholders.map(({ name, declaration, uses }) => ({
            name,
            ...declaration,
            uses
        })),
        secrets: read.envelope?.secrets ?? [],
        risks: config ? importRisks(config) : null,
        ...split(read.issues)
    }
}

export function importRoutes(options: ImportRouteOptions): Hono {
    const { auth, store, clock, ids, grantVersion, onEvent } = options
    const app = new Hono()

    /** Who may import: whoever may create projects and write their configuration. */
    async function importer(c: Context) {
        const allowed = await orgAccess(c, auth)

        if (!allowed.ok) {
            return allowed
        }

        for (const permission of ['project.create', 'project.configure'] as const) {
            if (!allowed.access.permissions.has(permission)) {
                return {
                    ok: false as const,
                    response: forbidden(
                        c,
                        permission,
                        'Your role in this organization cannot import projects: it creates a project and writes its configuration.'
                    )
                }
            }
        }

        return allowed
    }

    const invalidBody = (c: Context, issues: unknown) =>
        problem(c, {
            status: 422,
            code: 'validation.failed',
            title: 'The import is not valid',
            detail: 'Send {"envelope": {…}} to check an export, and add "project": {"slug", "name"}, "bindings" and "reviewedRisks": true to import it.',
            errors: issues
        })

    app.post('/import/check', tooLarge, async (c) => {
        const allowed = await importer(c)

        if (!allowed.ok) {
            return allowed.response
        }

        const body = await readBody(c, checkBody)

        if (!body.ok) {
            return invalidBody(c, body.issues)
        }

        return c.json(summary(readExport(body.value.envelope, { grantVersion })))
    })

    app.post('/import', tooLarge, async (c) => {
        const allowed = await importer(c)

        if (!allowed.ok) {
            return allowed.response
        }

        const body = await readBody(c, importBody)

        if (!body.ok) {
            return invalidBody(c, body.issues)
        }

        const { orgId, session } = allowed.access
        const read = readExport(body.value.envelope, { grantVersion })

        if (!read.envelope || read.issues.some((issue) => issue.severity === 'error')) {
            return problem(c, {
                status: 422,
                code: 'import.invalid',
                title: 'The export has errors',
                detail: 'Fix them in the file and import it again.',
                ...summary(read)
            })
        }

        if (body.value.reviewedRisks !== true) {
            return problem(c, {
                status: 422,
                code: 'import.risks_not_reviewed',
                title: 'Review what it would run first',
                detail: 'Read what the configuration would run and who may run it, then send "reviewedRisks": true.',
                ...summary(read)
            })
        }

        const bound = bindExport(read, body.value.bindings)

        if (!bound.document) {
            return problem(c, {
                status: 422,
                code: 'import.unbound',
                title: 'Placeholders need values',
                detail: 'Give every placeholder that needs one a value that fits it.',
                errors: bound.issues
            })
        }

        // The project is named as the person chose, not as the file says (14 §2.3).
        const document = bound.document as Record<string, unknown>
        document.project = { ...(document.project as Record<string, unknown>), ...body.value.project }

        // A value chosen for a placeholder can break the document (an email that is not one, say).
        const again = readExport({ ...read.envelope, document }, { grantVersion })
        const broken = again.issues.filter(
            (issue) => issue.severity === 'error' && issue.pointer[0] === 'document'
        )

        if (broken.length > 0 || unstorable(document)) {
            return problem(c, {
                status: 422,
                code: 'import.invalid',
                title: 'The values chosen do not fit',
                detail: 'A value chosen for a placeholder, or the project name, does not fit where it goes.',
                errors: broken
            })
        }

        const projectId = ids.next()
        const now = clock.now()

        try {
            await store.createProject({ id: projectId, orgId, ...body.value.project, now })
        } catch (error) {
            if (isSlugClash(error)) {
                return problem(c, {
                    status: 409,
                    code: 'project.slug_taken',
                    title: 'Slug taken',
                    detail: `This organization already has a project ${body.value.project.slug}. Choose another slug.`
                })
            }

            throw error
        }

        onEvent?.({ type: 'project.created', projectId, orgId, actor: `user:${session.user.id}` })

        const opened = await store.openDraft({
            id: ids.next(),
            orgId,
            projectId,
            document,
            baseRevisionId: null,
            schemaVersion: schemaVersionOf(document),
            authorId: session.user.id,
            now
        })

        // A new project has neither a draft nor a publish: only something broken gets here.
        if (!opened.created) {
            throw new Error(`The draft of new project ${projectId} could not be opened: ${opened.reason}`)
        }

        return c.json(
            {
                project: { id: projectId, ...body.value.project },
                draft: draftView(opened.draft),
                unboundConnections: bound.unboundConnections,
                secrets: read.envelope.secrets.map((secret) => secret.name)
            },
            201,
            { etag: etagOf(opened.draft) }
        )
    })

    return app
}
