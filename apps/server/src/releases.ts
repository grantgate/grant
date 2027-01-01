// SPDX-License-Identifier: Apache-2.0
// Announcing a release from CI (.plan/09 §7.1, §13.4, 03 §7.2 `api`): a project CI token with
// `release.create` sends the tag, and the project's published release types decide what it becomes. The
// token is checked before the body is read, and acts for its own project only.

import { ANNOUNCE_STATUSES, parseConfig, type ReleaseType } from '@grantgate/config-model'
import {
    type AnnouncePorts,
    type AnnounceResult,
    type ApiTokenPorts,
    announceRelease,
    MAX_AUTHOR_COMMITS,
    MAX_AUTHOR_LOGIN,
    MAX_AUTHOR_NAME,
    type ReleaseSummary
} from '@grantgate/core'
import type { ConfigStore, ProjectRow, RevisionRow } from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { describe } from './api-docs.ts'
import { type ApiTokenVariables, requireApiToken } from './api-token-auth.ts'
import { readBody } from './body.ts'
import { type Caller, type ClientIp, callerOf } from './client-ip.ts'
import { problem } from './problem.ts'
import { type RateLimit, rateLimit } from './rate-limit.ts'
import * as api from './releases.docs.ts'

export type ReleaseEvent = Caller & {
    type: 'release.announced' | 'release.reannounced'
    orgId: string
    actor: string
    releaseId: string
    projectId: string
    tag: string
    /** `api` for a CI token, `manual` for a person signed in. */
    source: 'api' | 'manual'
}

export interface ReleaseRouteOptions {
    tokens: ApiTokenPorts
    projects: Pick<ConfigStore, 'findProject' | 'getPublished'>
    releases: AnnouncePorts
    clientIp?: ClientIp
    /** Per token (09 §15.2); 120 a minute when left out. */
    limit?: RateLimit
    /** Creating a release signed in, on the announce's own path (`release-by-hand.ts`). */
    byHand?: ReleaseByHand
    onEvent?: (event: ReleaseEvent) => void
}

/** What a successful announce records: nothing for a send that changed nothing. */
export function releaseAuditEvent(
    c: Context,
    clientIp: ClientIp | undefined,
    result: Extract<AnnounceResult, { ok: true }>,
    actor: string,
    source: ReleaseEvent['source']
): ReleaseEvent | undefined {
    if (result.outcome === 'unchanged') return undefined

    return {
        type: result.outcome === 'created' ? 'release.announced' : 'release.reannounced',
        orgId: result.release.orgId,
        actor,
        releaseId: result.release.id,
        projectId: result.release.projectId,
        tag: result.release.tag,
        source,
        ...callerOf(c, clientIp ?? (() => null))
    }
}

export interface ReleaseByHand {
    body: z.ZodType
    /** Answers a request with a session cookie, and passes any other on to the announce. */
    handler: MiddlewareHandler
}

/** 09 §15.2: announces per token and minute. */
export const ANNOUNCE_RATE = { max: 120, windowMs: 60_000 }

/** A release keeps the 100 authors with the most commits; a list longer than this is a mistake. */
const AUTHORS_SENT_MAX = 1000
/** A release keeps the first 500 changes; a list longer than this is a mistake. */
export const CHANGES_SENT_MAX = 5000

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
    status: z.enum(ANNOUNCE_STATUSES).optional(),
    attempt: z.number().optional(),
    fields: z.record(z.string(), z.unknown()).optional(),
    authors: z
        .array(
            // Other keys, such as `email`, are neither kept nor refused.
            z.looseObject({
                name: z.string().max(MAX_AUTHOR_NAME),
                login: z.string().max(MAX_AUTHOR_LOGIN).nullish(),
                commits: z.int().min(0).max(MAX_AUTHOR_COMMITS).optional()
            })
        )
        .max(AUTHORS_SENT_MAX)
        .nullish()
        .describe(
            'Who wrote the release. Grant keeps the name, login and commits of the 100 with the most commits, and no email address. Left out, or with nothing that can be kept, a release of the same commit keeps the authors it has; `[]` clears them. A different list for a release already built is a new build, but the first list a release is told is added in place.'
        ),
    changes: z
        .array(
            // Text is cut to its limit rather than refused, and other keys are neither kept nor refused.
            z.looseObject({
                message: z.string().nullish(),
                sha: z.string().nullish(),
                author: z.looseObject({ name: z.string().nullish(), login: z.string().nullish() }).nullish(),
                pr: z.int().nullish(),
                prUrl: z.string().nullish(),
                issues: z.array(z.string()).nullish(),
                committedAt: z.string().nullish()
            })
        )
        .max(CHANGES_SENT_MAX)
        .nullish()
        .describe(
            'What is in the release, newest first. Grant keeps the first line of each message and no email address in names and messages, of at most 500 changes. Left out, or with nothing that can be kept, a release of the same commit keeps the list it has; `[]` clears it. A different list for a release already built is a new build, but the first list a release is told is added in place. A re-run of CI can compute another list for the same commit, such as `git log <last tag>..HEAD` once the tag exists: leave `changes` out on a re-run, which keeps the stored one.'
        ),
    buildUrl: z
        .string()
        .max(2000)
        .nullish()
        .describe(
            'The CI run that built the release: an `https` URL with no user name or password. Left out, a release of the same commit keeps it.'
        )
})

/** What the caller gets back of a release: what it is now, not the bookkeeping behind it. */
export const releaseView = (release: ReleaseSummary) => ({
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
    authors: release.authors,
    buildUrl: release.buildUrl,
    changesCount: release.changesCount,
    readyAt: release.readyAt?.toISOString() ?? null,
    createdAt: release.createdAt.toISOString(),
    updatedAt: release.updatedAt.toISOString()
})

type ReadTypes = { ok: true; types: ReleaseType[] } | { ok: false; message: string }

/** Revisions whose release types are kept read: a published revision never changes. */
const READ_REVISIONS = 200

/**
 * The release types of a published revision, read the way publish reads a document: migrated from its
 * schemaVersion (03 §20), checked and given every default, never cast. A document stored by an older build
 * or another version reads the same as one published today, or says why it cannot.
 */
export function releaseTypeReader() {
    const read = new Map<string, ReadTypes>()

    return (published: Pick<RevisionRow, 'id' | 'document'>): ReadTypes => {
        let types = read.get(published.id)

        if (!types) {
            const { config, issues } = parseConfig(published.document)

            types = config
                ? { ok: true, types: config.releaseTypes }
                : { ok: false, message: issues.map((issue) => issue.message).join('; ') }

            if (read.size >= READ_REVISIONS) {
                read.delete(read.keys().next().value as string)
            }

            read.set(published.id, types)
        }

        return types
    }
}

/**
 * The published release types a project's new release is read against, or why it takes none now. `again` ends
 * the hint: "…, then announce again."
 */
export async function takingReleases(
    c: Context,
    projects: Pick<ConfigStore, 'getPublished'>,
    releaseTypesOf: ReturnType<typeof releaseTypeReader>,
    project: ProjectRow,
    again: 'announce again' | 'create the release again'
) {
    const no = (response: Response) => ({ ok: false as const, response })
    const next = again === 'announce again' ? 'announce' : 'create'

    if (project.archived) {
        return no(
            problem(c, {
                status: 409,
                code: 'project.archived',
                ...said('project.archived.releases', {
                    params: { slug: project.slug, next },
                    title: 'Project archived',
                    detail: `Project ${project.slug} is archived, so it takes no new releases.`,
                    hint: `Restore it with PATCH /api/v1/projects/${project.slug} and {"archived": false}, then ${again}.`
                })
            })
        )
    }

    const published = project.publishedRevisionId ? await projects.getPublished(project.id) : undefined

    if (!published) {
        return no(
            problem(c, {
                status: 409,
                code: 'project.not_published',
                ...said('project.not_published.releases', {
                    params: { slug: project.slug, next },
                    title: 'Project not published',
                    detail: `Project ${project.slug} has no published configuration, so it has no release types yet.`,
                    hint: `Publish the project configuration in Grant, then ${again}.`
                })
            })
        )
    }

    const releaseTypes = releaseTypesOf(published)

    if (!releaseTypes.ok) {
        return no(
            problem(c, {
                status: 409,
                code: 'config.unreadable',
                ...said('config.unreadable.published', {
                    params: {
                        project: project.slug,
                        version: published.schemaVersion,
                        why: releaseTypes.message
                    },
                    title: 'Published configuration unreadable',
                    detail: `This Grant cannot read the published configuration of project ${project.slug} (schemaVersion ${published.schemaVersion}): ${releaseTypes.message}`,
                    hint: 'Upgrade Grant if the configuration is newer than it, or publish the configuration again.'
                })
            })
        )
    }

    return { ok: true as const, revisionId: published.id, releaseTypes: releaseTypes.types }
}

/**
 * What core made of a release that was sent, as both ways of sending one answer it. `named` is the title's
 * own words, where a person reads the refusal.
 */
export function answered(c: Context, result: AnnounceResult, refused: string, named?: Words) {
    if (!result.ok) {
        const { error } = result

        return problem(
            c,
            {
                status: error.status,
                code: error.code,
                title: refused,
                detail: error.message,
                ...(error.hint && { hint: error.hint }),
                ...((named || error.words) && {
                    words: { ...(named && { title: [named] }), ...error.words }
                }),
                ...(error.details !== undefined && { details: error.details })
            },
            error.status === 503 ? { 'retry-after': '2' } : {}
        )
    }

    // A new release is created; sending one again, changed or not, answers what it is now. The same send
    // twice is safe: the second changes nothing (03 D-03.20, 09 D-09.25).
    return c.json(
        {
            outcome: result.outcome,
            release: releaseView(result.release),
            warnings: result.warnings
        } satisfies z.infer<typeof api.announced>,
        result.outcome === 'created' ? 201 : 200
    )
}

/** `a minute`, `10 minutes`, `30 seconds`. */
export function windowText(ms: number) {
    const minutes = ms / 60_000

    if (Number.isInteger(minutes)) {
        return minutes === 1 ? 'a minute' : `${minutes} minutes`
    }

    return `${Math.ceil(ms / 1000)} seconds`
}

export function releaseRoutes(options: ReleaseRouteOptions): Hono<{ Variables: ApiTokenVariables }> {
    const app = new Hono<{ Variables: ApiTokenVariables }>()
    const limit = options.limit ?? rateLimit({ ...ANNOUNCE_RATE, clock: options.releases.clock })
    const releaseTypesOf = releaseTypeReader()

    // The path takes two bodies, so each says in the document whose it is.
    const whose = 'With a CI token. A release field may read other keys of this body, by its `from` path.'
    app.post('/:project/releases', describe(api.announce, announceBody.describe(whose)))
    if (options.byHand) {
        app.post('/:project/releases', describe(api.createByHand, options.byHand.body))
        app.post('/:project/releases', options.byHand.handler)
    }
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
                        detail: `This token announced more than ${limit.max} releases in ${windowText(limit.windowMs)}. Wait ${windowText(limit.windowMs)}, then try again.`
                    },
                    { 'retry-after': String(Math.ceil(limit.windowMs / 1000)) }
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

            const token = c.get('apiToken')
            // Read again: a slow body leaves time for the project to be archived, or published anew.
            const named = c.get('project')
            const project = (await options.projects.findProject(token.orgId, named.id)) ?? named
            const taking = await takingReleases(
                c,
                options.projects,
                releaseTypesOf,
                project,
                'announce again'
            )

            if (!taking.ok) {
                return taking.response
            }

            const { tag, type, commit, ref, url, status, attempt } = body.value
            const result = await announceRelease(options.releases, {
                orgId: token.orgId,
                projectId: project.id,
                configRevisionId: taking.revisionId,
                releaseTypes: taking.releaseTypes,
                source: { kind: 'api', ...(attempt !== undefined && { attempt }) },
                tag,
                ...(type !== undefined && { typeId: type }),
                commitSha: commit ?? null,
                ref: ref ?? null,
                url: url ?? null,
                ...(status && { status }),
                ...(body.value.authors && { authors: body.value.authors }),
                ...(body.value.changes && { changes: body.value.changes }),
                buildUrl: body.value.buildUrl ?? null,
                payload: body.value,
                actor: `token:${token.id}`
            })

            const answer = answered(c, result, 'Release not announced')
            if (result.ok) {
                const event = releaseAuditEvent(c, options.clientIp, result, `token:${token.id}`, 'api')
                if (event) options.onEvent?.(event)
            }
            return answer
        }
    )

    return app
}
