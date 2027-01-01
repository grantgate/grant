// SPDX-License-Identifier: Apache-2.0
// Reading releases, for anyone in the organization (.plan/09 §13.4, 05 §5–6): a project's releases a page at
// a time, newest first, and one release with its latest events. Announcing is in releases.ts, with a CI
// token; these are read with the session, like the rest of the dashboard.

import { RELEASE_STATUSES, type ReleaseStatus } from '@grantgate/config-model'
import { deploymentsOf, type KeptChange, type ReleaseRecord, type ReleaseSummary } from '@grantgate/core'
import type { ConfigStore, ProjectRow, ReleaseEventRow, ReleaseStore, RunReadStore } from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import { type Context, Hono } from 'hono'
import type { z } from 'zod'
import { describe } from './api-docs.ts'
import { type OrgAuth, orgAccess } from './org-access.ts'
import { cursorTime, cursorUuid, filterRefusal, readPage, writeCursor } from './paging.ts'
import { problem } from './problem.ts'
import { whereRan } from './release-ran.ts'
import * as api from './release-reads.docs.ts'
import { releaseView } from './releases.ts'
import { admittedConfigs, type RunViewPorts } from './run-view.ts'
import { UNSTORABLE } from './unstorable.ts'

export interface ReleaseReadOptions {
    auth: OrgAuth
    projects: Pick<ConfigStore, 'findProject' | 'getRevision'>
    releases: Pick<ReleaseStore, 'listReleases' | 'getRelease' | 'listReleaseEvents'> &
        Pick<RunReadStore, 'listNewestRuns' | 'listDeploymentRuns'>
    log: RunViewPorts['log']
}

/** Events a release's page shows: the latest, which is what anyone looks for; it says when there are more. */
export const RELEASE_EVENTS_SHOWN = 50

/** Longest part of a tag to search for: a tag is at most 255 characters (03 §7). */
export const MAX_SEARCH = 255

/** What a list or a release's page shows of a release: what it is, and who or what announced it. */
export const readView = (release: ReleaseSummary) => ({
    ...releaseView(release),
    source: release.source,
    announcedBy: release.announcedBy,
    supersededBy: release.supersededBy
})

/** As a list shows one: with where it ran. */
export const listedView = (release: ReleaseSummary, ran: z.infer<typeof api.ran>) => ({
    ...readView(release),
    ran
})

const changeView = (change: KeptChange) => ({
    sha: change.sha,
    message: change.message,
    author: change.authorName === null ? null : { name: change.authorName, login: change.authorLogin },
    pr: change.prNumber,
    prUrl: change.prUrl,
    issues: change.issueKeys,
    committedAt: change.committedAt?.toISOString() ?? null
})

/** A deploy result's `report` hashes what was sent, what is not kept included, so it is not shown. */
export const eventView = (event: ReleaseEventRow) => {
    const { report, ...payload } = event.payload

    return {
        id: event.id,
        type: event.type,
        actor: event.actor,
        payload,
        createdAt: event.createdAt.toISOString()
    }
}

const notFound = (c: Context, answer: { title: string; detail: string; words: Words }) =>
    problem(c, { status: 404, code: 'not_found', ...answer })

type FilterError = { pointer: string; code: string; message: string; words?: Words }

type Filter =
    | { ok: true; releaseTypeId?: string; statuses?: ReleaseStatus[]; search?: string }
    | { ok: false; errors: FilterError[] }

/** What the dashboard calls each filter, so the person reads which one to change. */
const FILTER_NAMES: Record<string, string> = {
    '/type': 'Type',
    '/status': 'Status',
    '/q': 'Tag',
    '/limit': 'limit',
    '/cursor': 'cursor'
}

/** Why one filter is not taken: its message, and what names it inside the refusal's detail. */
const why = (message: string, named: (detail: string) => { words: Words }) => ({
    message,
    words: named(message).words
})

/** U+0000 or half of a surrogate pair: Postgres cannot compare them, so no release has one. */
const unreadable = (pointer: string, value: string | undefined): FilterError[] =>
    value !== undefined && UNSTORABLE.test(value)
        ? [
              {
                  pointer,
                  code: 'invalid',
                  ...why('Has U+0000 or half of a surrogate pair, which no tag or type holds.', (detail) =>
                      said('release.filter.unstorable', { detail })
                  )
              }
          ]
        : []

/** `?type=`, `?status=ready,building` and `?q=`, or what is wrong with them. */
function readFilter(c: Context): Filter {
    const type = c.req.query('type')
    const status = c.req.query('status')
    const search = c.req.query('q')
    const statuses = status === undefined ? undefined : status.split(',')
    const errors = [
        ...(type !== undefined && (type.length < 1 || type.length > 200)
            ? [
                  {
                      pointer: '/type',
                      code: 'invalid',
                      ...why('A release type id, 1 to 200 characters.', (detail) =>
                          said('release.filter.type', { detail })
                      )
                  }
              ]
            : []),
        ...(statuses?.some((value) => !(RELEASE_STATUSES as readonly string[]).includes(value))
            ? [
                  {
                      pointer: '/status',
                      code: 'invalid',
                      ...why(
                          `One or more of ${RELEASE_STATUSES.join(', ')}, separated by commas.`,
                          (detail) =>
                              said('release.filter.status', {
                                  params: { statuses: [...RELEASE_STATUSES] },
                                  detail
                              })
                      )
                  }
              ]
            : []),
        // What is searched for: spaces around a tag are no part of it.
        ...(search !== undefined && search.trim().length > MAX_SEARCH
            ? [
                  {
                      pointer: '/q',
                      code: 'invalid',
                      ...why(`At most ${MAX_SEARCH} characters.`, (detail) =>
                          said('release.filter.search', { params: { max: MAX_SEARCH }, detail })
                      )
                  }
              ]
            : []),
        ...unreadable('/type', type),
        ...unreadable('/q', search)
    ]

    if (errors.length > 0) {
        return { ok: false, errors }
    }

    const trimmed = search?.trim()

    return {
        ok: true,
        ...(type !== undefined && { releaseTypeId: type }),
        ...(statuses !== undefined && { statuses: statuses as ReleaseStatus[] }),
        ...(trimmed && { search: trimmed })
    }
}

export function releaseReadRoutes({ auth, projects, releases, log }: ReleaseReadOptions): Hono {
    const app = new Hono()

    app.get('/projects/:project/releases', describe(api.listReleases))
    app.get('/projects/:project/releases', async (c) => {
        const allowed = await orgAccess(c, auth)

        if (!allowed.ok) {
            return allowed.response
        }

        const filter = readFilter(c)
        const page = readPage(c, ([createdAt, id]) => {
            const at = cursorTime(createdAt)
            const after = cursorUuid(id)

            return at && after ? { createdAt: at, id: after } : null
        })

        // Everything wrong with the request at once, so it is fixed in one go.
        if (!page.ok || !filter.ok) {
            const errors = [...(page.ok ? [] : page.errors), ...(filter.ok ? [] : filter.errors)]

            return problem(c, {
                status: 422,
                code: 'validation.failed',
                ...filterRefusal(FILTER_NAMES, errors),
                errors
            })
        }

        const scope = { orgId: allowed.access.orgId }
        const ref = c.req.param('project')
        const project = await projects.findProject(scope.orgId, ref)

        if (!project) {
            return notFound(
                c,
                said('not_found.config_project', {
                    params: { ref },
                    title: 'Not found',
                    detail: `There is no project ${ref} in this organization.`
                })
            )
        }

        const { ok: _ok, ...query } = filter
        // One more than asked, to know whether another page follows.
        const rows = await releases.listReleases(scope, {
            ...query,
            projectId: project.id,
            limit: page.limit + 1,
            ...(page.after && { after: page.after })
        })
        const items = rows.slice(0, page.limit)
        const last = items.at(-1)
        const ranIn = await whereRan(
            { runs: releases, configs: projects, log },
            scope.orgId,
            project,
            items.map(({ id }) => id)
        )

        return c.json({
            items: items.map((release) => listedView(release, ranIn(release.id))),
            nextCursor:
                rows.length > page.limit && last ? writeCursor([last.createdAt.toISOString(), last.id]) : null
        } satisfies z.infer<typeof api.releasePage>)
    })

    /** By the published configuration; empty where the project has none that can be read. */
    async function deploymentsNow(orgId: string, project: ProjectRow, release: ReleaseRecord) {
        const published = project.publishedRevisionId
            ? await admittedConfigs(
                  { store: projects, log },
                  orgId
              )({
                  id: null,
                  project,
                  configRevisionId: project.publishedRevisionId
              })
            : undefined
        if (!published) return {}
        const runs = await releases.listDeploymentRuns({ orgId }, project.id, [release.id])

        return Object.fromEntries(
            Object.entries(deploymentsOf(published, release, runs)).map(([id, { finishedAt, ...entry }]) => [
                id,
                { ...entry, finishedAt: finishedAt?.toISOString() ?? null }
            ])
        )
    }

    app.get('/releases/:releaseId', describe(api.release))
    app.get('/releases/:releaseId', async (c) => {
        const allowed = await orgAccess(c, auth)

        if (!allowed.ok) {
            return allowed.response
        }

        const scope = { orgId: allowed.access.orgId }
        // Grant's ids are lowercase; one typed in capitals is the same release.
        const id = c.req.param('releaseId').toLowerCase()
        const release = await releases.getRelease(scope, id)
        const project = release && (await projects.findProject(scope.orgId, release.projectId))

        if (!release || !project) {
            return notFound(
                c,
                said('not_found.release_actions', {
                    title: 'Not found',
                    detail: 'There is no such release in this organization.'
                })
            )
        }

        // One more than shown, to know whether older ones are left out.
        const events = await releases.listReleaseEvents(scope, release.id, { last: RELEASE_EVENTS_SHOWN + 1 })

        return c.json({
            release: readView(release),
            changes: release.changes.map(changeView),
            project: { id: project.id, slug: project.slug, name: project.name },
            events: events.slice(-RELEASE_EVENTS_SHOWN).map(eventView),
            olderEvents: events.length > RELEASE_EVENTS_SHOWN,
            deployments: await deploymentsNow(scope.orgId, project, release)
        } satisfies z.infer<typeof api.releaseDetail>)
    })

    return app
}
