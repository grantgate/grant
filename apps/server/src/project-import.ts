// SPDX-License-Identifier: Apache-2.0
// Importing an export or a template as a new project (03 §21.3, 04 §17.2, 09 D-09.28): first checked, which
// shows its placeholders, secrets and what it would run, then created with the values chosen for its
// placeholders, as a draft that goes through review and publish like any other (04 D-04.8). The file is
// untrusted (13 §5.5): nothing in it is run, and its patterns are only shown.

import {
    bindExport,
    type ConfigIssue,
    configIssue,
    EXPORT_LIMITS,
    FORBIDDEN_KEYS,
    headerNameHider,
    label,
    type OrgConnection,
    type ProjectConfig,
    parseConfig,
    type ReadExport,
    readExport,
    slug,
    targetIssues
} from '@grantgate/config-model'
import { type Clock, checkConfig, type IdGenerator, importRisks } from '@grantgate/core'
import { type ConfigStore, isSlugClash } from '@grantgate/db'
import { said } from '@grantgate/words'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import { tooManyChecks } from './check-limit.ts'
import { type ClientIp, callerOf } from './client-ip.ts'
import type { OrgConnections } from './connectors.ts'
import { forbidden, type OrgAccess, type OrgAuth, orgAccess, removedMeanwhile } from './org-access.ts'
import { problem } from './problem.ts'
import { CHECK_CONTEXT, etagOf, schemaVersionOf, unstorable } from './project-config.ts'
import * as api from './project-import.docs.ts'
import type { ProjectEvent } from './projects.ts'
import type { RateLimit } from './rate-limit.ts'

export interface ImportRouteOptions {
    auth: OrgAuth
    store: Pick<ConfigStore, 'createProject'>
    clock: Clock
    ids: IdGenerator
    /** This server's version: an export that needs a newer Grant is refused (14 §2.2). */
    grantVersion: string
    /** The organization's connections: an id the document names must be one of them (CFG-200). */
    connections: OrgConnections
    /** A person's checks, shared with the routes of a project's configuration. */
    checks: RateLimit
    /** GRANT_TRUST_PROXY's address of the caller, kept with each event. */
    clientIp: ClientIp
    onEvent?: (event: ProjectEvent) => void
}

/** `GRANT_MAX_BODY_KB` for imports (09 §16): a document of 256 KB, a template's docs, and escaping. */
export const IMPORT_BODY_LIMIT = 4096 * 1024

// Any JSON: what is not an export, `readExport` says so in words for the person who pasted it (CFG-100).
const envelope = z.unknown()
const checkBody = z.strictObject({ envelope })
const binding = z.union([z.string().max(1000), z.array(z.string().max(1000)).max(100), z.null()])
const importBody = z.strictObject({
    envelope,
    project: z.strictObject({ slug, name: label }),
    // At most one per placeholder an export may declare, counted before any is read.
    bindings: z
        .custom<object>(
            (value) =>
                value !== null &&
                typeof value === 'object' &&
                !Array.isArray(value) &&
                Object.keys(value).length <= EXPORT_LIMITS.placeholders &&
                // A reserved key would set the record's prototype rather than be refused.
                !Object.keys(value).some((key) => (FORBIDDEN_KEYS as readonly string[]).includes(key)),
            {
                message: `Expected an object of at most ${EXPORT_LIMITS.placeholders} bindings, by placeholder name`
            }
        )
        .pipe(z.record(z.string().max(100), binding))
        .default({})
        // The check above has no shape of its own for the API's document.
        .meta({
            type: 'object',
            description: 'What each placeholder of the export is bound to, by its name.'
        }),
    /** The person read what the configuration would run (04 §17.2 step 5): the server does not guess it. */
    reviewedRisks: z.literal(true).optional()
})

const tooLarge = bodyLimit({
    maxSize: IMPORT_BODY_LIMIT,
    onError: (c) =>
        problem(c, {
            status: 413,
            code: 'request.too_large',
            ...said('request.too_large.import', {
                params: { mb: IMPORT_BODY_LIMIT / 1024 / 1024 },
                title: 'Export too large',
                detail: `An export is at most ${IMPORT_BODY_LIMIT / 1024 / 1024} MB; its document at most 256 KB.`
            })
        })
})

const split = (issues: ConfigIssue[]) => ({
    errors: issues.filter((issue) => issue.severity === 'error'),
    warnings: issues.filter((issue) => issue.severity === 'warning')
})

/** A character the database cannot store (U+0000, half a surrogate pair), as an issue at its path. */
function storable(envelope: unknown, document: unknown): ConfigIssue[] {
    const cannot = unstorable(document)

    const found =
        cannot?.reason === 'character'
            ? [
                  configIssue(
                      envelope,
                      'CFG-103',
                      ['document', ...cannot.pointer],
                      said('CFG-103.unstorable_import', {
                          message:
                              'Text has the character U+0000 or half of a surrogate pair, which cannot be stored: remove it'
                      })
                  )
              ]
            : []

    return found.map(headerNameHider(envelope))
}

/**
 * `readExport`, then the publish checks and storage checks. Placeholders can still be unbound
 * (04 §17.2 step 2), and what only stops publishing warns, so that an imported draft can repair it.
 */
export function readImport(
    envelope: unknown,
    grantVersion: string,
    connections: ReadonlyMap<string, OrgConnection> = CHECK_CONTEXT.connections
): ReadExport {
    const read = readExport(envelope, { grantVersion })

    // A document refused as too large or too deep is not walked again; one that did not parse has nothing
    // more to check.
    if (!read.envelope || read.issues.some((issue) => issue.code === 'CFG-407')) {
        return read
    }

    const checked = read.parsed?.config
        ? checkConfig(read.envelope.document, {
              ...CHECK_CONTEXT,
              connections,
              // It becomes a new project.
              project: { id: null },
              requireBound: false,
              transfer: true
          })
        : { errors: [], warnings: [] }
    const rooted = [...checked.errors, ...checked.warnings].map((issue) =>
        configIssue(envelope, issue.code, ['document', ...issue.pointer], issue, issue.params, issue.severity)
    )
    const known = new Set(read.issues.map((issue) => `${issue.code} ${issue.path}`))

    return {
        ...read,
        issues: [
            ...read.issues,
            ...rooted.filter((issue) => !known.has(`${issue.code} ${issue.path}`)),
            ...storable(envelope, read.envelope.document)
        ]
    }
}

/** Body issues at their path (`project.slug`), so a page can say which field. */
export const atPaths = (issues: Array<{ pointer: string; code: string; message: string }>) =>
    issues.map((issue) => ({ ...issue, path: issue.pointer.slice(1).replaceAll('/', '.') }))

/** What the check shows, and what the import repeats when it refuses. */
export function summary(read: ReadExport) {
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

/** Who may import: whoever may create projects and write their configuration. */
export async function mayImport(c: Context, auth: OrgAuth) {
    const allowed = await orgAccess(c, auth)

    if (!allowed.ok) {
        return allowed
    }

    for (const permission of ['project.create', 'project.configure'] as const) {
        if (!allowed.access.permissions.has(permission)) {
            const { detail, words } = said('auth.forbidden.import', {
                params: { permission },
                title: `Needs ${permission}`,
                detail: 'Your role in this organization cannot import projects: it creates a project and writes its configuration.'
            })

            return { ok: false as const, response: forbidden(c, permission, detail, words) }
        }
    }

    return allowed
}

/** The organization access of whoever imports, checked before the body is read. */
type Importing = { Variables: { importer: OrgAccess } }

export function importRoutes(options: ImportRouteOptions) {
    const { auth, store, clock, ids, grantVersion, clientIp, onEvent } = options
    const app = new Hono<Importing>()

    /** Whoever may not import is refused before a byte of the body is read (13 §1: untrusted input). */
    const authorize: MiddlewareHandler<Importing> = async (c, next) => {
        const allowed = await mayImport(c, auth)

        if (!allowed.ok) {
            return allowed.response
        }

        c.set('importer', allowed.access)
        await next()
    }

    /** Asked before the body is read, so that a refused call's is not. */
    const limited: MiddlewareHandler<Importing> = async (c, next) => {
        if (!options.checks.take(c.get('importer').session.user.id)) return tooManyChecks(c)
        await next()
    }

    const invalidBody = (c: Context, issues: Array<{ pointer: string; code: string; message: string }>) =>
        problem(c, {
            status: 422,
            code: 'validation.failed',
            // The project's slug and name are what a person types; the rest is the page's (or a client's) to get right.
            ...(issues.every((issue) => issue.pointer.startsWith('/project/'))
                ? said('validation.failed.import_project', {
                      title: 'The import is not valid',
                      detail: 'The slug is lowercase letters, digits and dashes (such as web-app), and the name is 1 to 60 characters on one line.'
                  })
                : said('validation.failed.import_body', {
                      title: 'The import is not valid',
                      detail: 'Send {"envelope": {…}} to check an export, and add "project": {"slug", "name"}, "bindings" and "reviewedRisks": true to import it.'
                  })),
            errors: atPaths(issues)
        })

    app.post('/import/check', describe(api.checkImport, checkBody))
    app.post('/import/check', authorize, limited, tooLarge, async (c) => {
        const body = await readBody(c, checkBody)

        if (!body.ok) {
            return invalidBody(c, body.issues)
        }

        const { orgId } = c.get('importer')

        return c.json(
            summary(readImport(body.value.envelope, grantVersion, await options.connections(orgId)))
        )
    })

    app.post('/import', describe(api.importProject, importBody))
    app.post('/import', authorize, limited, tooLarge, async (c) => {
        const body = await readBody(c, importBody)

        if (!body.ok) {
            return invalidBody(c, body.issues)
        }

        const { orgId, session } = c.get('importer')
        const connections = await options.connections(orgId)
        const read = readImport(body.value.envelope, grantVersion, connections)

        if (!read.envelope || read.issues.some((issue) => issue.severity === 'error')) {
            return problem(c, {
                status: 422,
                code: 'import.invalid',
                ...said('import.invalid.file', {
                    title: 'The export has errors',
                    detail: 'Fix them in the file and import it again.'
                }),
                ...summary(read)
            })
        }

        if (body.value.reviewedRisks !== true) {
            return problem(c, {
                status: 422,
                code: 'import.risks_not_reviewed',
                ...said('import.risks_not_reviewed', {
                    title: 'Review what it would run first',
                    detail: 'Read what the configuration would run and who may run it, then send "reviewedRisks": true.'
                }),
                ...summary(read)
            })
        }

        const bound = bindExport(read, body.value.bindings, { connections })

        if (!bound.document) {
            // Values missing, or given that do not fit (or for no placeholder): said as what it is.
            const misfit = bound.issues.some((issue) => issue.code === 'CFG-608' || issue.code === 'CFG-606')

            return problem(c, {
                status: 422,
                ...(misfit
                    ? {
                          code: 'import.invalid',
                          ...said('import.invalid.values', {
                              title: 'The values chosen do not fit',
                              detail: 'Change each value listed so it fits its placeholder.'
                          })
                      }
                    : {
                          code: 'import.unbound',
                          ...said('import.unbound', {
                              title: 'Placeholders need values',
                              detail: 'Give every placeholder that needs one a value that fits it.'
                          })
                      }),
                errors: bound.issues
            })
        }

        // The project is named as the person chose, not as the file says (14 §2.3).
        const document = bound.document as Record<string, unknown>
        document.project = { ...(document.project as Record<string, unknown>), ...body.value.project }

        // The draft as publishing will judge it, at its own paths.
        const publishing = checkConfig(document, { ...CHECK_CONTEXT, connections, project: { id: null } })
        // A value chosen for a placeholder can break the document (an email that is not one, say): the bound
        // document itself is read again, as publishing will read it, whatever the rest of the envelope is.
        const rooted = { document }
        const broken = [
            // A value chosen for a target is newly written: a URL or a wrong shape, in either mode.
            ...targetIssues(document, { refuse: true }).map((issue) =>
                configIssue(rooted, issue.code, ['document', ...issue.pointer], issue)
            ),
            ...parseConfig(document)
                .issues.filter((issue) => issue.severity === 'error')
                .map((issue) =>
                    configIssue(rooted, issue.code, ['document', ...issue.pointer], issue, issue.params)
                ),
            ...storable(rooted, document),
            // A connection bound where it cannot serve (a GitHub one for a Google Chat channel, say), checked
            // at each place it is used as publishing will check it, whatever the placeholder declared.
            // What a publish says of these is the same whether or not every placeholder has to be bound.
            ...publishing.errors
                .filter(
                    (issue) =>
                        issue.code === 'CFG-200' ||
                        issue.code === 'CFG-201' ||
                        (issue.code === 'CFG-407' && issue.params?.normalized === true)
                )
                .map((issue) =>
                    configIssue(rooted, issue.code, ['document', ...issue.pointer], issue, issue.params)
                )
        ]

        if (broken.length > 0) {
            return problem(c, {
                status: 422,
                code: 'import.invalid',
                ...said('import.invalid.placement', {
                    title: 'The values chosen do not fit',
                    detail: 'A value chosen for a placeholder, or the project name, does not fit where it goes.'
                }),
                errors: broken
            })
        }

        const projectId = ids.next()
        const draftId = ids.next()

        const now = clock.now()

        // The project and its draft in one atomic write: never a project left without the draft it came for.
        try {
            const made = await store.createProject({
                id: projectId,
                orgId,
                ...body.value.project,
                now,
                createdBy: session.user.id,
                draft: {
                    id: draftId,
                    document,
                    schemaVersion: schemaVersionOf(document),
                    authorId: session.user.id
                }
            })
            // Their body may have arrived long after they were checked.
            if (!made) return removedMeanwhile(c)
        } catch (error) {
            if (isSlugClash(error)) {
                return problem(c, {
                    status: 409,
                    code: 'project.slug_taken',
                    ...said('project.slug_taken.import', {
                        params: { slug: body.value.project.slug },
                        title: 'Slug taken',
                        detail: `This organization already has a project ${body.value.project.slug}. Choose another slug.`
                    })
                })
            }

            throw error
        }

        onEvent?.({
            type: 'project.created',
            projectId,
            orgId,
            actor: `user:${session.user.id}`,
            ...callerOf(c, clientIp)
        })

        // The draft as written, not read back: someone may already have changed it.
        const draft = { id: draftId, draftVersion: 1 }

        // What an import takes but publishing refuses, a connection not chosen yet included, is in `publishing`
        // for the new draft to put right.
        return c.json(
            {
                project: { id: projectId, ...body.value.project },
                draft: {
                    ...draft,
                    status: 'draft',
                    baseRevisionId: null,
                    editors: [session.user.id],
                    savedAt: now.toISOString(),
                    savedBy: { id: session.user.id, name: session.user.name },
                    submittedAt: null,
                    submittedBy: null,
                    changeSummary: null,
                    rejection: null,
                    document
                },
                unboundConnections: bound.unboundConnections,
                secrets: read.envelope.secrets.map((secret) => secret.name),
                errors: publishing.errors,
                warnings: publishing.warnings
            } satisfies z.infer<typeof api.imported>,
            201,
            { etag: etagOf(draft) }
        )
    })

    return app
}
