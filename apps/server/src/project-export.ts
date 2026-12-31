// SPDX-License-Identifier: Apache-2.0
// Exporting a project's published configuration (03 §21, 04 §17.1, 14 §2.4, 09 D-09.30): the envelope that
// import reads, with a placeholder for every connection and for each value the person chose to leave out.
// A POST, since the choices and a template's metadata travel in the body; nothing is written. What is
// handed out is read back the way import reads it first, so an export Grant gives can always be imported.

import {
    addressesIn,
    type BuiltExport,
    buildExport,
    configIssue,
    EXPORT_KINDS,
    EXPORT_LIMITS,
    headerNameHider,
    LIMITS,
    mentionsOf,
    type ProjectConfig,
    parseConfig,
    type Segment,
    VAR_NAME,
    valuePlaceholderProblem
} from '@grantgate/config-model'
import type { Clock } from '@grantgate/core'
import type { ConfigStore, ProjectRow } from '@grantgate/db'
import { type ParamsOf, said } from '@grantgate/words'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import { tooManyChecks } from './check-limit.ts'
import { forbidden, inProject, type OrgAuth, orgAccess, type ProjectRoles } from './org-access.ts'
import { problem } from './problem.ts'
import * as api from './project-export.docs.ts'
import { atPaths, readImport } from './project-import.ts'
import type { RateLimit } from './rate-limit.ts'

export interface ExportRouteOptions {
    auth: OrgAuth
    store: Pick<ConfigStore, 'findProject' | 'getPublished'>
    /** The project roles of the caller, which add to what their organization role allows (12 §12.4). */
    roles: ProjectRoles
    clock: Clock
    /** This server's version, which the export says it came from. */
    grantVersion: string
    /** A person's checks: an export is checked as it is made. */
    checks: RateLimit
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
    docs: z.record(z.string(), z.unknown()).optional(),
    /**
     * The revision the person chose from: what a newer one adds was never offered to leave out, so it is
     * refused rather than exported.
     */
    revision: z.int().min(1).optional()
})

type Exporting = { Variables: { project: ProjectRow; userId: string } }

/** What to do about something a file may not hold, and the kind of that advice. */
type Fix<Kind extends string> = { fix: Kind; name: string; advice: string }

/** How to leave out a repository still named at `pointer`: it depends on where it is. */
function repoFix(config: ProjectConfig, pointer: readonly Segment[]): Fix<ParamsOf<'CFG-610'>['fix']> {
    const [part, list, at, field] = pointer
    const unnamed = <Kind extends string>(fix: Kind, advice: string) => ({ fix, name: '', advice })

    if (part !== 'document') return unnamed('without', 'write this without it')

    // Another source's repository (a subgroup's, say) holds no template: only leaving it out too does.
    if (list === 'sources' && field === 'repo') {
        const name = config.sources[at as number]?.id ?? ''

        return { fix: 'source', name, advice: `leave out the repository of source ${name} too` }
    }

    if (list === 'variables' && field === 'value') {
        const variable = config.variables[at as number]
        const name = variable?.key ?? ''

        return variable && valuePlaceholderProblem(variable.value) === null
            ? {
                  fix: 'variable_out',
                  name,
                  advice: `leave the value of variable ${name} out too (its box on the Export page)`
              }
            : {
                  fix: 'variable_change',
                  name,
                  advice: `change the value of variable ${name} in a draft and publish`
              }
    }

    return pointer.includes('executor')
        ? unnamed(
              'project_var',
              'write `{{ project.vars.NAME }}` here instead, with a variable NAME you leave out, and publish'
          )
        : unnamed('rewrite', 'write this without it (in a variable you leave out, say) and publish')
}

/** How to leave out an address found at `pointer` of a template: it depends on where it is. */
function addressFix(built: BuiltExport, pointer: readonly Segment[]): Fix<ParamsOf<'CFG-609'>['fix']> {
    const [part, list, at, field] = pointer
    const unnamed = <Kind extends string>(fix: Kind, advice: string) => ({ fix, name: '', advice })

    if (part !== 'document') return unnamed('without', 'write this without one')

    if (list === 'variables' && field === 'value') {
        const variable = built.document.variables[at as number]
        const name = variable?.key ?? ''

        // A value no placeholder could take back cannot be left out: it is changed instead.
        return variable && valuePlaceholderProblem(variable.value) === null
            ? {
                  fix: 'variable_out',
                  name,
                  advice: `leave the value of variable ${name} out (its box on the Export page)`
              }
            : {
                  fix: 'variable_change',
                  name,
                  advice: `change the value of variable ${name} in a draft so it holds no address, and publish`
              }
    }

    // Only the groups of who may run or approve: elsewhere `groups` is a key like any other.
    const shape = pointer.map((segment) => (typeof segment === 'number' ? '#' : segment)).join('.')

    if (
        /^document\.actions\.#\.guards\.(run|approve)\.groups\.#$/.test(shape) ||
        shape === 'document.environments.#.policies.approvals.approvers.groups.#'
    ) {
        return unnamed('group', 'name the group by its team slug, in a draft, and publish')
    }

    return unnamed('publish', 'write this without one in a draft and publish, or export as a project')
}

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
        const access = await inProject(allowed.access, options.roles, project.id, options.clock.now())

        if (!access.permissions.has('project.configure')) {
            return forbidden(
                c,
                'project.configure',
                `Your roles in this organization and in project ${project.slug} cannot see or export its configuration. Ask a project admin for the builder role.`
            )
        }

        c.set('project', project)
        c.set('userId', allowed.access.session.user.id)
        await next()
    }

    /** Asked before the body is read, so that a refused call's is not. */
    const limited: MiddlewareHandler<Exporting> = async (c, next) => {
        if (!options.checks.take(c.get('userId'))) return tooManyChecks(c)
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

    app.post('/:project/export', describe(api.exportProject, exportBody))
    app.post('/:project/export', authorize, limited, tooLarge, async (c: Context<Exporting>) => {
        const body = await readBody(c, exportBody)

        if (!body.ok) {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                title: 'The export request is not valid',
                detail: 'Fix the fields listed in errors and export again.',
                errors: atPaths(body.issues)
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

        if (body.value.revision !== undefined && body.value.revision !== published.number) {
            return problem(c, {
                status: 409,
                code: 'export.revision_changed',
                title: 'Published since',
                detail: `Revision ${published.number} is published now, not revision ${body.value.revision} that you chose from: what it adds was not offered to leave out.`,
                hint: 'Look at the choices again for the revision published now, then export.'
            })
        }

        // Read as publish reads it: migrated to this version's schema, every default filled in.
        const { config, issues } = parseConfig(published.document)

        if (!config) {
            return problem(c, {
                status: 409,
                code: 'export.invalid',
                title: 'The published configuration cannot be exported',
                // Publish stores the document with every default filled in, and never measures that again: one
                // that grew too large so is not mended by publishing it again, only by making it smaller.
                detail: issues.some((issue) => issue.code === 'CFG-407')
                    ? 'The published configuration, with every default filled in, is larger or deeper than Grant reads. Remove what it does not need in a draft and publish it, then export.'
                    : 'This version of Grant cannot read the published configuration. Publish it again from a draft, then export.',
                errors: issues
            })
        }

        // A choice naming what the document does not have (renamed since the page loaded, say) would let
        // the value it meant to leave out go into the file: said, rather than exported.
        const { variables = [], repos = [] } = body.value.choices
        const values = new Map(config.variables.map((variable) => [variable.key, variable.value]))
        const sources = new Set(config.sources.map((source) => source.id))
        const missing = (pointer: string, what: string) => ({
            pointer,
            code: 'not_found',
            message: `Revision ${published.number} has no ${what}.`
        })
        const unknown = [
            ...variables.flatMap((key, at) =>
                values.has(key) ? [] : [missing(`/choices/variables/${at}`, `variable ${key}`)]
            ),
            ...repos.flatMap((id, at) =>
                sources.has(id) ? [] : [missing(`/choices/repos/${at}`, `source ${id}`)]
            )
        ]

        if (unknown.length > 0) {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                title: 'The configuration changed',
                detail: `What to leave out names what revision ${published.number}, published now, does not have. Load the page again and choose again.`,
                errors: atPaths(unknown)
            })
        }

        // A placeholder takes one line of 1 to 1000 characters: a value it could not take back is not left
        // out, since whoever imports the file could not give it again.
        const unfit = variables.flatMap((key, at) => {
            const problem = valuePlaceholderProblem(values.get(key) as string)

            return problem
                ? [
                      {
                          pointer: `/choices/variables/${at}`,
                          code: 'invalid',
                          message: `Variable ${key} ${problem}, which a placeholder cannot take: leave it in, or change it to one line of 1 to 1000 characters and publish.`
                      }
                  ]
                : []
        })

        if (unfit.length > 0) {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                title: 'A value cannot be left out',
                detail: unfit.map((error) => error.message).join(' '),
                errors: atPaths(unfit)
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
        // Use the import checks so the resulting file can be imported. What only stops publishing (an older
        // freeze schedule, what a connector finds) is a warning to them, so the owner can move a revision
        // and repair it in the new draft.
        const read = readImport(built, options.grantVersion)
        // A template holds no one's address (14 D-14.10): not in its document where no placeholder goes, nor
        // in its metadata and docs, written as it is exported.
        const addresses =
            built.kind === 'grant.template'
                ? addressesIn({ metadata: built.metadata, docs: built.docs, document: built.document }).map(
                      (pointer) => {
                          const { fix, name, advice } = addressFix(built, pointer)
                          const why = said('CFG-609', {
                              params: { fix, name },
                              message: `A template holds no one’s address: ${advice}`
                          })

                          return configIssue(built, 'CFG-609', pointer, why)
                      }
                  )
                : []
        // A repository chosen to be left out, still named where no placeholder can stand: the file would
        // name it, and what an import makes would go on using it.
        const left = config.sources.filter((source) => repos.includes(source.id))
        const named = left.flatMap((source) =>
            mentionsOf(
                { metadata: built.metadata, docs: built.docs, document: built.document },
                source.repo
            ).map((pointer) => {
                const { repo } = source
                const { fix, name, advice } = repoFix(config, pointer)
                const why = said('CFG-610', {
                    params: { repo, fix, name },
                    message: `Repository ${repo}, chosen to be left out, is still named here: ${advice}, or leave the repository in`
                })

                return configIssue(built, 'CFG-610', pointer, why)
            })
        )
        const errors = [
            ...read.issues.filter((issue) => issue.severity === 'error'),
            ...[...addresses, ...named].map(headerNameHider(built))
        ]

        // A file that did not parse has an error among these that says why: the check only tells the types.
        if (errors.length > 0 || !read.envelope) {
            const placeholders = Object.keys(built.placeholders).length

            return problem(c, {
                status: 422,
                code: 'export.invalid',
                title: 'This export could not be imported',
                // Too many placeholders cannot be fixed in the request alone, so it says how to have fewer.
                // The placeholder count only: CFG-113 is also any text or list too long.
                detail: errors.some((issue) => issue.code === 'CFG-113' && issue.path === 'placeholders')
                    ? `This export needs ${placeholders} placeholders and a file holds at most ${EXPORT_LIMITS.placeholders}. ${
                          built.kind === 'grant.template'
                              ? 'A template leaves out every channel target and list of people: give the same people to several buttons, or roles instead of people, and publish; or export as a project.'
                              : 'Leave fewer values out.'
                      }`
                    : 'Import would refuse this file for what is listed in errors: fix each, then export again.',
                errors
            })
        }

        // The file as import parses it, so that it has every field the format gives a default, whatever the
        // request left out. Which revision went into it: the page may have shown an older one.
        return c.json(read.envelope, 200, { 'x-grant-revision': String(published.number) })
    })

    return app
}
