// SPDX-License-Identifier: Apache-2.0
// Creating a release in Grant (.plan/02 US-037, 03 §7.2 `manual`): a signed-in person with `release.create`
// in the project sends the tag and the fields, and the announce's own path decides what becomes of them,
// under their name. Only a release type that takes releases made by hand does.

import { type AnnouncePorts, announceRelease } from '@grantgate/core'
import type { ConfigStore, ProjectRow } from '@grantgate/db'
import { said } from '@grantgate/words'
import type { Context, MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { readBody } from './body.ts'
import type { ClientIp } from './client-ip.ts'
import { forbidden, inProject, type OrgAuth, orgAccess, type ProjectRoles } from './org-access.ts'
import { problem } from './problem.ts'
import { type RateLimit, rateLimit } from './rate-limit.ts'
import {
    ANNOUNCE_BODY_LIMIT,
    ANNOUNCE_RATE,
    answered,
    type ReleaseByHand,
    type ReleaseEvent,
    releaseAuditEvent,
    releaseTypeReader,
    takingReleases,
    windowText
} from './releases.ts'

export interface ReleaseByHandOptions {
    auth: OrgAuth
    /** Whether the request carries Grant's session cookie. */
    signedIn(cookie: string | undefined): boolean
    roles: ProjectRoles
    projects: Pick<ConfigStore, 'findProject' | 'getPublished'>
    releases: AnnouncePorts
    /** Per person; 120 a minute when left out, as each CI token has. */
    limit?: RateLimit
    /** GRANT_TRUST_PROXY's address of the caller, kept with each event. */
    clientIp?: ClientIp
    onEvent?: (event: ReleaseEvent) => void
}

/** How long the two may be that the form does not cap: past it the schema's sentence is named, as below. */
const MAX_TYPED: Readonly<Record<string, number>> = { '/commit': 100, '/url': 2000 }

/** The announce's keys a person has a say in. A build's status, attempt, authors and changes are CI's. */
const createBody = z.strictObject({
    tag: z.string(),
    type: z.string().max(100).optional(),
    commit: z
        .string()
        .max(MAX_TYPED['/commit'] as number)
        .optional(),
    ref: z.string().optional(),
    url: z
        .string()
        .max(MAX_TYPED['/url'] as number)
        .optional(),
    fields: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('Each field of the release type by its key, wherever CI would put it in an announcement.')
})

/** What the schema says of a text past its length, with what names it: a person can paste one that long. */
const tooLong = (issue: { pointer: string; code: string; message: string }) => {
    const max = MAX_TYPED[issue.pointer]

    return issue.code === 'too_big' && max !== undefined
        ? { ...issue, ...said('release.body_too_long', { params: { max }, message: issue.message }) }
        : issue
}

interface Creator {
    orgId: string
    userId: string
    project: ProjectRow
}

/** The limit in the words of its length: "a minute" says no number. */
function tooMany({ max, windowMs }: Pick<RateLimit, 'max' | 'windowMs'>) {
    const title = 'Too many releases'
    const window = windowText(windowMs)
    const detail = `You sent more than ${max} releases in ${window}. Wait ${window}, then try again.`
    const minutes = windowMs / 60_000

    if (minutes === 1) {
        return said('rate_limited.releases.minute', { params: { max }, title, detail })
    }

    return Number.isInteger(minutes)
        ? said('rate_limited.releases.minutes', { params: { max, minutes }, title, detail })
        : said('rate_limited.releases.seconds', {
              params: { max, seconds: Math.ceil(windowMs / 1000) },
              title,
              detail
          })
}

export function releaseByHand(options: ReleaseByHandOptions): ReleaseByHand {
    const { auth, projects, releases } = options
    const limit = options.limit ?? rateLimit({ ...ANNOUNCE_RATE, clock: releases.clock })
    const releaseTypesOf = releaseTypeReader()
    const bounded = bodyLimit({
        maxSize: ANNOUNCE_BODY_LIMIT,
        onError: (c) =>
            problem(c, {
                status: 413,
                code: 'request.too_large',
                ...said('request.too_large.release', {
                    params: { kb: ANNOUNCE_BODY_LIMIT / 1024 },
                    title: 'Body too large',
                    detail: `A release can be sent as at most ${ANNOUNCE_BODY_LIMIT / 1024} KB.`
                })
            })
    })

    async function create(c: Context, { orgId, userId, project: named }: Creator) {
        const body = await readBody(c, createBody)

        if (!body.ok) {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                ...said('validation.failed.release', {
                    title: 'The release is not valid',
                    detail: 'Fix the fields listed in errors and create the release again.'
                }),
                errors: body.issues.map(tooLong)
            })
        }

        // Read again: a slow body leaves time for the project to be archived, or published anew.
        const project = (await projects.findProject(orgId, named.id)) ?? named
        const taking = await takingReleases(c, projects, releaseTypesOf, project, 'create the release again')

        if (!taking.ok) {
            return taking.response
        }

        const { tag, type, commit, ref, url } = body.value
        const result = await announceRelease(releases, {
            orgId,
            projectId: project.id,
            configRevisionId: taking.revisionId,
            releaseTypes: taking.releaseTypes,
            source: { kind: 'manual' },
            tag,
            ...(type !== undefined && { typeId: type }),
            commitSha: commit ?? null,
            ref: ref ?? null,
            url: url ?? null,
            payload: body.value,
            actor: `user:${userId}`
        })

        const refused = 'Release not created'
        const answer = answered(c, result, refused, said('release.not_created', { title: refused }).words)
        if (result.ok) {
            const event = releaseAuditEvent(c, options.clientIp, result, `user:${userId}`, 'manual')
            if (event) options.onEvent?.(event)
        }
        return answer
    }

    const handler: MiddlewareHandler = async (c, next) => {
        // CI announces with its token and no session: that request is the announce's to answer.
        if (!options.signedIn(c.req.header('cookie'))) return next()

        // A token is the announce's. Sent with a session, neither says who is asking, whether it is good or not,
        // so the session is not taken in its place. Another scheme, a proxy's password say, is not Grant's.
        if (/^bearer\b/i.test(c.req.header('authorization') ?? '')) {
            return problem(c, {
                status: 400,
                code: 'auth.ambiguous',
                title: 'Two kinds of credentials',
                detail: 'Send either the session cookie, to create the release yourself, or a token, to announce it. Not both.'
            })
        }

        const allowed = await orgAccess(c, auth)

        if (!allowed.ok) return allowed.response

        const userId = allowed.access.session.user.id

        if (!limit.take(userId)) {
            return problem(
                c,
                { status: 429, code: 'rate_limited', ...tooMany(limit) },
                { 'retry-after': String(Math.ceil(limit.windowMs / 1000)) }
            )
        }

        const { orgId } = allowed.access
        const ref = c.req.param('project') ?? ''
        const project = await projects.findProject(orgId, ref)

        if (!project) {
            return problem(c, {
                status: 404,
                code: 'not_found',
                ...said('not_found.config_project', {
                    params: { ref },
                    title: 'Project not found',
                    detail: `There is no project ${ref} in this organization.`
                })
            })
        }

        const access = await inProject(allowed.access, options.roles, project.id, releases.clock.now())

        if (!access.permissions.has('release.create')) {
            const refused = said('auth.forbidden.create_release', {
                params: { project: project.slug },
                title: 'Needs release.create',
                detail: `Your roles in this organization and in project ${project.slug} cannot create releases. Ask a project admin for the deployer role.`
            })

            return forbidden(c, 'release.create', refused.detail, refused.words)
        }

        let response: Response | undefined
        const tooLarge = await bounded(c, async () => {
            response = await create(c, { orgId, userId, project })
        })

        return tooLarge ?? (response as Response)
    }

    return { body: createBody.describe('Signed in, by hand.'), handler }
}
