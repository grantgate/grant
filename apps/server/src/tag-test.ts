// SPDX-License-Identifier: Apache-2.0
// The tag pattern tester (.plan/03 §7.3, 04 §8.2): which release type takes a tag, the version read from it,
// and why the others do not, by the draft or the published configuration. It asks what announcing asks
// (matchTag), so it cannot say otherwise. Nothing is written.

import { parseConfig, RELEASE_SOURCE_KINDS, type ReleaseType } from '@grantgate/config-model'
import {
    type AnnounceError,
    type Clock,
    matchTagByType,
    type ReleaseVersion,
    versionCaptures
} from '@grantgate/core'
import type { ConfigStore } from '@grantgate/db'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import { forbidden, inProject, type OrgAuth, orgAccess, type ProjectRoles } from './org-access.ts'
import { problem } from './problem.ts'
import { rateLimit } from './rate-limit.ts'
import { releaseTypeReader } from './releases.ts'
import * as api from './tag-test.docs.ts'

export interface TagTestRouteOptions {
    auth: OrgAuth
    store: Pick<ConfigStore, 'findProject' | 'getOpenRevision' | 'getPublished'>
    roles: ProjectRoles
    clock: Clock
}

/** As many tags as a source's recent ones (04 §8.2). */
const MAX_TAGS = 50

/**
 * How long one request may spend matching. Patterns run on this process's one thread, and RE2 stays linear
 * but not fast: a long counted repetition takes a good part of a second on a long tag.
 */
const TIME_BUDGET_MS = 5000

/** Room for what the schema takes: 50 tags of 1,024 characters, each up to six bytes when escaped. */
const MAX_BODY = 512 * 1024

class TooSlow extends Error {}

/** A person's tests in a minute, to each server process. */
const PER_MINUTE = 30

/** Before each run of patterns: lets other requests run, and stops the test once it has had its time. */
function pacer(clock: Clock) {
    const deadline = clock.now().getTime() + TIME_BUDGET_MS

    return async () => {
        await new Promise((resolve) => setImmediate(resolve))
        if (clock.now().getTime() > deadline) throw new TooSlow()
    }
}

const testBody = z.strictObject({
    // Longer than a release may be, so that the answer can say a tag is too long.
    tags: z.array(z.string().max(1024)).min(1).max(MAX_TAGS),
    config: z.enum(['draft', 'published']).default('draft'),
    source: z
        .strictObject({
            kind: z.enum(RELEASE_SOURCE_KINDS),
            source: z.string().max(100).optional(),
            workflow: z.string().max(200).optional(),
            conclusion: z.enum(['success', 'failure']).optional()
        })
        .default({ kind: 'api' })
        .describe('Where the release would come from. An announcement over the API or CLI is `api`.'),
    ref: z.string().max(1024).optional(),
    type: z.string().max(100).optional()
})

type Asked = z.infer<typeof testBody>

const refusalOf = ({ code, message, hint }: AnnounceError) => ({ code, message, ...(hint && { hint }) })

const versionOf = ({ scheme, raw, major, minor, patch, prerelease, build }: ReleaseVersion) => ({
    scheme,
    raw,
    ...(major !== undefined && { major }),
    ...(minor !== undefined && { minor }),
    ...(patch !== undefined && { patch }),
    prerelease,
    build
})

async function resultOf(
    tag: string,
    releaseTypes: readonly ReleaseType[],
    { source, ref, type }: Asked,
    pace: () => Promise<void>
): Promise<z.infer<typeof api.tagResult>> {
    // Each type on its own too, so that one does not hide why another does not take the tag.
    const { taken, each } = await matchTagByType({ releaseTypes, source, tag, ref, typeId: type }, pace)
    const types: z.infer<typeof api.tagResult>['types'] = []

    for (const { id, match } of each) {
        if (!match.ok) {
            types.push({ type: id, version: null, refusal: refusalOf(match.error) })
            continue
        }
        // Reading the groups runs the version pattern again.
        await pace()
        const captures = versionCaptures(tag, match.type.version)

        types.push({
            type: id,
            version: versionOf(match.version),
            ...(captures && { captures }),
            refusal: null
        })
    }

    return {
        tag,
        type: taken.ok ? taken.type.id : null,
        version: taken.ok ? versionOf(taken.version) : null,
        refusal: taken.ok ? null : refusalOf(taken.error),
        types
    }
}

export function tagTestRoutes({ auth, store, roles, clock }: TagTestRouteOptions): Hono {
    const app = new Hono()
    const publishedTypes = releaseTypeReader()

    /** The project, for a caller who may configure it, or the answer to send instead. */
    async function configurable(c: Context) {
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
            ? { ok: true as const, project, userId: allowed.access.session.user.id }
            : {
                  ok: false as const,
                  response: forbidden(
                      c,
                      'project.configure',
                      `Your roles in this organization and in project ${project.slug} cannot test its configuration. Ask a project admin for the builder role.`
                  )
              }
    }

    const rate = rateLimit({ max: PER_MINUTE, windowMs: 60_000, clock })
    // Patterns run on this process's one thread: a second test beside one would take as much of it again.
    let testing = false
    const later = (c: Context, detail: string, seconds: number) =>
        problem(
            c,
            { status: 429, code: 'rate_limited', title: 'Too many tag tests', detail },
            { 'retry-after': String(seconds) }
        )

    app.post('/:project/release-types/test', describe(api.testTags, testBody))
    app.post(
        '/:project/release-types/test',
        bodyLimit({
            maxSize: MAX_BODY,
            onError: (c) =>
                problem(c, {
                    status: 413,
                    code: 'request.too_large',
                    title: 'Body too large',
                    detail: `Send at most ${MAX_TAGS} tags, in a body of at most ${MAX_BODY / 1024} KB.`
                })
        }),
        async (c) => {
            c.header('cache-control', 'no-store')
            const before = await configurable(c)
            if (!before.ok) return before.response

            if (!rate.take(before.userId)) {
                return later(
                    c,
                    `You can send up to ${PER_MINUTE} tag tests per minute. Wait a minute, then send this one again.`,
                    60
                )
            }
            const body = await readBody(c, testBody)

            if (!body.ok) {
                return problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    title: 'The test is not valid',
                    detail: `Send {"tags": ["v1.2.3"]} with 1 to ${MAX_TAGS} tags, and "config": "published" to test what is published.`,
                    errors: body.issues
                })
            }

            // Asked again: a slow body leaves time to lose the role.
            const now = await configurable(c)
            if (!now.ok) return now.response
            const { project } = now
            const { config, tags } = body.value
            let revisionId: string
            let releaseTypes: readonly ReleaseType[]

            if (config === 'draft') {
                const draft = await store.getOpenRevision(project.id)

                if (!draft) {
                    return problem(c, {
                        status: 404,
                        code: 'config.no_draft',
                        title: 'No draft',
                        detail: `Project ${project.slug} has no open draft. Send "config": "published" to test what is published.`
                    })
                }
                const parsed = parseConfig(draft.document)

                if (!parsed.config) {
                    return problem(c, {
                        status: 422,
                        code: 'config.invalid',
                        title: 'The configuration has errors',
                        detail: 'The draft cannot be read as a configuration, so no tag can be tested against it. Fix these errors first.',
                        errors: parsed.issues
                    })
                }
                revisionId = draft.id
                releaseTypes = parsed.config.releaseTypes
            } else {
                const published = project.publishedRevisionId
                    ? await store.getPublished(project.id)
                    : undefined

                if (!published) {
                    return problem(c, {
                        status: 404,
                        code: 'project.not_published',
                        title: 'Project not published',
                        detail: `Project ${project.slug} has no published configuration yet. Test its draft instead.`
                    })
                }
                const types = publishedTypes(published)

                if (!types.ok) {
                    return problem(c, {
                        status: 409,
                        code: 'config.unreadable',
                        title: 'Published configuration unreadable',
                        detail: `This Grant cannot read the published configuration of project ${project.slug} (schemaVersion ${published.schemaVersion}): ${types.message}`,
                        hint: 'Upgrade Grant if the configuration is newer than it, or publish the configuration again.'
                    })
                }
                revisionId = published.id
                releaseTypes = types.types
            }

            if (testing) {
                return later(c, 'Another tag test is running. Send this one again in a few seconds.', 5)
            }
            testing = true
            const pace = pacer(clock)
            const results: z.infer<typeof api.tagResult>[] = []

            try {
                for (const tag of tags) {
                    results.push(await resultOf(tag, releaseTypes, body.value, pace))
                }
            } catch (error) {
                if (!(error instanceof TooSlow)) throw error

                return problem(c, {
                    status: 422,
                    code: 'release.test_too_slow',
                    title: 'The patterns are too slow',
                    detail: `Testing these tags took more than ${TIME_BUDGET_MS / 1000} seconds, so it was stopped. A tag or version pattern here is very slow to match: shorten it (long repetitions such as {0,1000} are the usual cause), or send fewer tags.`
                })
            } finally {
                testing = false
            }

            return c.json({ config, revisionId, results } satisfies z.infer<typeof api.tested>)
        }
    )

    return app
}
