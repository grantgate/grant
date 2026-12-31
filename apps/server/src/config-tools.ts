// SPDX-License-Identifier: Apache-2.0
// What the tools for writing a configuration share (.plan/09 §13.3): a project its caller may configure, and
// its draft or published configuration to try something against.

import { type ConfigIssue, type ProjectConfig, parseConfig } from '@grantgate/config-model'
import type { Clock } from '@grantgate/core'
import type { ConfigStore, ProjectRow, RevisionRow } from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import type { Context } from 'hono'
import { forbidden, inProject, type OrgAuth, orgAccess, type ProjectRoles } from './org-access.ts'
import { problem } from './problem.ts'

export interface ConfigToolPorts {
    auth: OrgAuth
    store: Pick<ConfigStore, 'findProject' | 'getOpenRevision' | 'getPublished'>
    roles: ProjectRoles
    clock: Clock
}

export const TRIED_CONFIGS = ['draft', 'published'] as const

export type TriedConfig = (typeof TRIED_CONFIGS)[number]

/**
 * The project the path names, for a caller who may configure it, or the answer to send instead. `cannot`
 * ends "Your roles … cannot".
 */
export async function configurableProject(
    c: Context,
    { auth, store, roles, clock }: ConfigToolPorts,
    cannot: string
) {
    const allowed = await orgAccess(c, auth)
    if (!allowed.ok) return allowed
    const ref = c.req.param('project') ?? ''
    const project = await store.findProject(allowed.access.orgId, ref)

    if (!project) {
        return {
            ok: false as const,
            response: problem(c, {
                status: 404,
                code: 'not_found',
                title: 'Project not found',
                detail: `There is no project ${ref} in this organization.`
            })
        }
    }
    const access = await inProject(allowed.access, roles, project.id, clock.now())

    return access.permissions.has('project.configure')
        ? {
              ok: true as const,
              project,
              userId: allowed.access.session.user.id,
              userName: allowed.access.session.user.name
          }
        : {
              ok: false as const,
              response: forbidden(
                  c,
                  'project.configure',
                  `Your roles in this organization and in project ${project.slug} cannot ${cannot}. Ask a project admin for the builder role.`
              )
          }
}

type Read =
    | { ok: true; revisionId: string; config: ProjectConfig; revision: RevisionRow }
    | { ok: false; response: Response }

/** The open draft or the published configuration, read as publish reads a document, or why not. */
export async function triedConfig(
    c: Context,
    store: Pick<ConfigToolPorts['store'], 'getOpenRevision' | 'getPublished'>,
    project: ProjectRow,
    which: TriedConfig,
    /** What to do where there is no draft, for a route that takes no `config`. */
    noDraft = 'Ask for the published configuration instead, with config set to published.'
): Promise<Read> {
    const no = (response: Response) => ({ ok: false as const, response })
    const revision =
        which === 'draft'
            ? await store.getOpenRevision(project.id)
            : project.publishedRevisionId
              ? await store.getPublished(project.id)
              : undefined

    if (!revision) {
        return no(
            which === 'draft'
                ? problem(c, {
                      status: 404,
                      code: 'config.no_draft',
                      title: 'No draft',
                      detail: `Project ${project.slug} has no open draft. ${noDraft}`
                  })
                : problem(c, {
                      status: 404,
                      code: 'project.not_published',
                      title: 'Project not published',
                      detail: `Project ${project.slug} has no published configuration yet. Ask for its draft instead.`
                  })
        )
    }
    const parsed = parseConfig(revision.document)

    if (parsed.config) return { ok: true, revisionId: revision.id, config: parsed.config, revision }

    if (which === 'draft') {
        return no(
            configInvalid(
                c,
                said('config.invalid.tried', {
                    title: INVALID,
                    detail: 'The draft cannot be read as a configuration, so nothing can be tried against it. Fix these errors first.'
                }),
                parsed.issues
            )
        )
    }
    // Each issue's own sentence is in English here: the detail lists them as one text.
    const why = parsed.issues.map((issue) => issue.message).join('; ')

    return no(
        problem(c, {
            status: 409,
            code: 'config.unreadable',
            ...said('config.unreadable.published', {
                params: { project: project.slug, version: revision.schemaVersion, why },
                title: 'Published configuration unreadable',
                detail: `This Grant cannot read the published configuration of project ${project.slug} (schemaVersion ${revision.schemaVersion}): ${why}`,
                hint: 'Upgrade Grant if the configuration is newer than it, or publish the configuration again.'
            })
        })
    )
}

export const INVALID = 'The configuration has errors'

/** `text` is what was not done, with its id where a tester page asks for it. */
export const configInvalid = (
    c: Context,
    text: string | { detail: string; words: Words },
    errors: readonly ConfigIssue[]
) =>
    problem(c, {
        status: 422,
        code: 'config.invalid',
        title: INVALID,
        ...(typeof text === 'string' ? { detail: text } : text),
        errors: [...errors]
    })
