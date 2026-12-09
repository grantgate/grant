// SPDX-License-Identifier: Apache-2.0
// Announcing a release from CI (.plan/09 §7.1, §13.4, 03 §7.2 `api`): a project CI token with
// `release.create` sends the tag, and the project's published release types decide what it becomes. The
// token is checked before the body is read, and acts for its own project only.

import { type ProjectConfig, parseConfig, type ReleaseType, SCHEMA_VERSION } from '@grantgate/config-model'
import { type AnnouncePorts, type ApiTokenPorts, announceRelease, type ReleaseRecord } from '@grantgate/core'
import type { ConfigStore, RevisionRow } from '@grantgate/db'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { type ApiTokenVariables, requireApiToken } from './api-token-auth.ts'
import { readBody } from './body.ts'
import type { ClientIp } from './client-ip.ts'
import { problem } from './problem.ts'
import { type RateLimit, rateLimit } from './rate-limit.ts'

export interface ReleaseRouteOptions {
    tokens: ApiTokenPorts
    projects: Pick<ConfigStore, 'findProject' | 'getPublished'>
    releases: AnnouncePorts
    clientIp?: ClientIp
    /** Per token (09 §15.2); 120 a minute when left out. */
    limit?: RateLimit
}

/** 09 §15.2: announces per token and minute. */
export const ANNOUNCE_RATE = { max: 120, windowMs: 60_000 }

/** `GRANT_MAX_BODY_KB` default (09 §16): room for every field a release type can hold. */
export const ANNOUNCE_BODY_LIMIT = 512 * 1024

/**
 * The announce body. Other keys are kept: a field's `from` path may read anywhere in it (03 §7.5), so
 * `artifact.url` can come from `{"artifact": {"url": …}}`. Core checks the values; this checks the types.
 */
const announceBody = z.looseObject({
    tag: z.string(),
    type: z.string().max(100).optional(),
    commit: z.string().max(100).optional(),
    ref: z.string().optional(),
    url: z.string().max(2000).optional(),
    status: z.enum(['building', 'ready', 'failed']).optional(),
    attempt: z.number().optional(),
    fields: z.record(z.string(), z.unknown()).optional()
})

/** What the caller gets back of a release: what it is now, not the bookkeeping behind it. */
export const releaseView = (release: ReleaseRecord) => ({
    id: release.id,
    projectId: release.projectId,
    type: release.releaseTypeId,
    tag: release.tag,
    version: release.version.raw,
    commitSha: release.commitSha,
    ref: release.ref,
    url: release.url,
    status: release.status,
    revision: release.revision,
    fields: release.fields,
    readyAt: release.readyAt?.toISOString() ?? null,
    createdAt: release.createdAt.toISOString(),
    updatedAt: release.updatedAt.toISOString()
})

/**
 * The release types of a published revision. One published at this schemaVersion was normalized when it
 * was published; an older or newer one is migrated and read again on the way (03 §20), never cast.
 */
function releaseTypesOf(
    published: Pick<RevisionRow, 'document' | 'schemaVersion'>
): { ok: true; types: ReleaseType[] } | { ok: false; message: string } {
    if (published.schemaVersion === SCHEMA_VERSION) {
        return { ok: true, types: (published.document as ProjectConfig).releaseTypes }
    }

    const { config, issues } = parseConfig(published.document)

    return config
        ? { ok: true, types: config.releaseTypes }
        : { ok: false, message: issues.map((issue) => issue.message).join('; ') }
}

export function releaseRoutes(options: ReleaseRouteOptions): Hono<{ Variables: ApiTokenVariables }> {
    const app = new Hono<{ Variables: ApiTokenVariables }>()
    const limit = options.limit ?? rateLimit({ ...ANNOUNCE_RATE, clock: options.releases.clock })

    app.post(
        '/:project/releases',
        requireApiToken({
            ports: options.tokens,
            projects: options.projects,
            permission: 'release.create',
            clientIp: options.clientIp
        }),
        async (c, next) => {
            if (!limit.take(c.get('apiToken').id)) {
                return problem(
                    c,
                    {
                        status: 429,
                        code: 'rate_limited',
                        title: 'Too many announcements',
                        detail: `This token announced more than ${limit.max} releases in a minute. Wait a minute, then try again.`
                    },
                    { 'retry-after': '60' }
                )
            }

            await next()
        },
        bodyLimit({
            maxSize: ANNOUNCE_BODY_LIMIT,
            onError: (c) =>
                problem(c, {
                    status: 413,
                    code: 'request.too_large',
                    title: 'Body too large',
                    detail: `An announcement can be at most ${ANNOUNCE_BODY_LIMIT / 1024} KB.`
                })
        }),
        async (c) => {
            const body = await readBody(c, announceBody)

            if (!body.ok) {
                return problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    title: 'The announcement is not valid',
                    detail: 'Fix the fields listed in errors and announce again.',
                    errors: body.issues
                })
            }

            const project = c.get('project')
            const token = c.get('apiToken')
            const published = project.publishedRevisionId
                ? await options.projects.getPublished(project.id)
                : undefined

            if (!published) {
                return problem(c, {
                    status: 409,
                    code: 'project.not_published',
                    title: 'Project not published',
                    detail: `Project ${project.slug} has no published configuration, so it has no release types yet.`,
                    hint: 'Publish the project configuration in Grant, then announce again.'
                })
            }

            const releaseTypes = releaseTypesOf(published)

            if (!releaseTypes.ok) {
                return problem(c, {
                    status: 409,
                    code: 'config.unreadable',
                    title: 'Published configuration unreadable',
                    detail: `This Grant cannot read the published configuration of project ${project.slug} (schemaVersion ${published.schemaVersion}): ${releaseTypes.message}`,
                    hint: 'Upgrade Grant if the configuration is newer than it, or publish the configuration again.'
                })
            }

            const { tag, type, commit, ref, url, status, attempt } = body.value
            const result = await announceRelease(options.releases, {
                orgId: token.orgId,
                projectId: project.id,
                configRevisionId: published.id,
                releaseTypes: releaseTypes.types,
                source: { kind: 'api', ...(attempt !== undefined && { attempt }) },
                tag,
                ...(type !== undefined && { typeId: type }),
                commitSha: commit ?? null,
                ref: ref ?? null,
                url: url ?? null,
                ...(status && { status }),
                payload: body.value,
                actor: `token:${token.id}`
            })

            if (!result.ok) {
                const { error } = result

                return problem(
                    c,
                    {
                        status: error.status,
                        code: error.code,
                        title: 'Release not announced',
                        detail: error.message,
                        ...(error.hint && { hint: error.hint }),
                        ...(error.details !== undefined && { details: error.details })
                    },
                    error.status === 503 ? { 'retry-after': '2' } : {}
                )
            }

            // A new release is created; announcing one again, changed or not, answers what it is now. The
            // same announce sent twice is safe: the second changes nothing (03 D-03.20, 09 D-09.25).
            return c.json(
                {
                    outcome: result.outcome,
                    release: releaseView(result.release),
                    warnings: result.warnings
                },
                result.outcome === 'created' ? 201 : 200
            )
        }
    )

    return app
}
