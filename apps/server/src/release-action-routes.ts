// SPDX-License-Identifier: Apache-2.0
// What the signed-in person can do with a release now (.plan/08 §4.9, 12 §13): for each environment the
// actions its card would offer, and why one of them cannot be pressed. It only advises: nothing is written,
// and `POST /api/v1/runs` judges each start again.

import { permissionsOfOrgRole, permissionsOfProjectRoles } from '@grantgate/auth'
import { type ProjectConfig, parseConfig } from '@grantgate/config-model'
import {
    type Clock,
    type LastSucceededRun,
    namesTeamsOnly,
    type ReleaseRecord,
    type RunHistoryRepository,
    tooLargeSaid
} from '@grantgate/core'
import type {
    ConfigStore,
    GuardedCallbackResultStore,
    HoldTarget,
    ProjectRoleStore,
    ProjectRow,
    ReleaseStore,
    RunStore
} from '@grantgate/db'
import { type Context, Hono } from 'hono'
import { describe } from './api-docs.ts'
import { type OrgAuth, orgAccess } from './org-access.ts'
import { problem } from './problem.ts'
import { rateLimit } from './rate-limit.ts'
import * as api from './release-action-routes.docs.ts'
import { type Answer, type Blocked, type Offer, releaseOffers } from './release-offers.ts'
import { matchesRevisionHash } from './revision-hash.ts'
import { hasCalendarPolicy, inRunList, liveRoles, mayCancel, projectRolesOf } from './run-shared.ts'
import { shortCache } from './short-cache.ts'

export interface ReleaseActionOptions {
    auth: OrgAuth
    store: Pick<ConfigStore, 'getProject' | 'getRevision'> &
        Pick<ProjectRoleStore, 'listApprovalCandidates'> &
        Pick<ReleaseStore, 'getRelease'> &
        Pick<RunStore, 'findReleaseHolds'> &
        Pick<GuardedCallbackResultStore, 'databaseTime'> &
        RunHistoryRepository
    clock: Clock
    log?: { error(fields: object, message: string): void }
}

/** A person's reads in a minute, to each server process: a page reads again while it is open. */
export const ACTION_READS_PER_MINUTE = 30

/** Said in place of an action that only a builder is told about: it names none, and counts none. */
const UNEVALUATED =
    'An action is not shown because its condition could not be evaluated. A project builder can correct it.'

type Action = ProjectConfig['actions'][number]

/** The database's time, and the app's clock as it stood just before the database was asked. */
interface Clocks {
    asked: number
    databaseNow: Date
}

/** The run that succeeded last in an environment, as a place says it. */
function succeededLast({ run, release }: LastSucceededRun) {
    return { run: { ...run, finishedAt: run.finishedAt.toISOString() }, release }
}

/** What the person asking holds in the project. */
interface Person {
    mayRun: boolean
    /** Told of what the rules hide. */
    configures: boolean
    roles: ReturnType<typeof projectRolesOf>
    email: string | null
}

/** Why the person may not run the action, whatever the release is. */
function refusedPerson(action: Action, person: Person): Blocked | undefined {
    if (!person.mayRun) {
        return {
            code: 'auth.forbidden',
            title: 'Needs action.run',
            detail: 'Ask a project admin for a role that can run actions in this project.',
            permission: 'action.run'
        }
    }
    if (inRunList(action, person.roles, person.email)) return undefined

    return {
        code: 'run.not_in_run_list',
        title: 'Not on the action’s run list',
        detail: 'Ask a project admin to allow your role or verified email in the action’s run guard. Team-only guards are not supported yet.',
        ...(namesTeamsOnly(action.guards.run) && { teamsOnly: true as const })
    }
}

/** Refuses the offers that another run holds back: its lock, or the action's rerun policy. */
function holdBack(offer: Offer, { lock, rerun }: Awaited<ReturnType<RunStore['findRunHolds']>>) {
    if (lock) {
        offer.blocked = {
            code: 'run.lock_conflict',
            title: 'Another run holds the lock',
            detail: `Wait for run #${lock.number} to end. If it has not been sent to your provider, ${mayCancel}.`,
            holder: lock
        }
    } else if (rerun) {
        offer.blocked = {
            code: 'run.rerun_not_allowed',
            title: 'Rerun not allowed',
            detail: `The action’s rerun policy does not allow another run after run #${rerun.number}, of this release revision and environment.`,
            blockedBy: rerun
        }
    }
}

export function releaseActionRoutes({ auth, store, clock, log }: ReleaseActionOptions): Hono {
    const app = new Hono()
    const reads = rateLimit({ max: ACTION_READS_PER_MINUTE, windowMs: 60_000, clock })

    const conflict = (code: string, title: string, detail: string) => ({
        refusal: { status: 409 as const, code, title, detail }
    })
    const INVALID = conflict(
        'run.invalid_config',
        'Published configuration is invalid',
        'Ask a project builder to fix and publish the configuration before running an action.'
    )
    // Only what is the same for everyone: who asks, their roles and the runs are read anew each time.
    const kept = shortCache<Awaited<ReturnType<typeof judgeRevision>>['value']>(clock)

    const notFound = (c: Context) =>
        problem(c, {
            status: 404,
            code: 'not_found',
            title: 'Not found',
            detail: 'There is no such release in this organization.'
        })
    const unread = (c: Context) =>
        problem(
            c,
            {
                status: 503,
                code: 'run.snapshot_unavailable',
                title: 'Could not read what can be run',
                detail: 'Load the release again.'
            },
            { 'retry-after': '1' }
        )

    /**
     * What the release offers by the project's published configuration, or why that cannot be said; null
     * where the revision the project points at is not the published one.
     */
    async function judge(release: ReleaseRecord, project: ProjectRow, time: Clocks) {
        if (project.archived) {
            return conflict(
                'project.archived',
                'Project archived',
                `Project ${project.slug} is archived, so nothing can be run in it. Restore it first.`
            )
        }
        const revisionId = project.publishedRevisionId
        if (!revisionId) {
            return conflict(
                'project.not_published',
                'Project not published',
                `Project ${project.slug} has no published configuration, so there is nothing to run yet. Publish it first.`
            )
        }
        // Every write to a release raises its row version, and every publish makes a new revision.
        const key = [project.orgId, release.id, release.rowVersion, revisionId].join(' ')

        return kept(key, () => judgeRevision(release, project, revisionId, time))
    }

    /** The judgement of one revision, and until when it holds: 0 where there is none to keep. */
    async function judgeRevision(
        release: ReleaseRecord,
        project: ProjectRow,
        revisionId: string,
        { asked, databaseNow }: Clocks
    ) {
        const scope = { orgId: project.orgId, projectId: project.id, exactId: true }
        const revision = await store.getRevision(revisionId, scope)
        if (revision?.status !== 'published') return { value: null, until: 0 }
        const config = matchesRevisionHash(revision) ? parseConfig(revision.document).config : undefined
        if (!config) return { value: INVALID, until: 0 }
        const now = clock.now()
        const offers = releaseOffers({ release, config, project, now, calendarNow: databaseNow })
        // Only under a calendar policy does the judgement stop holding at a time of its own, which the
        // database's clock tells: what is left of it is counted on the app's.
        const until = config.environments.some(hasCalendarPolicy)
            ? asked + (offers.validUntil - databaseNow.getTime())
            : Number.MAX_SAFE_INTEGER

        return { value: { revisionId, ...offers }, until }
    }

    async function readClocks(): Promise<Clocks> {
        const asked = clock.now().getTime()

        return { asked, databaseNow: await store.databaseTime() }
    }

    async function answer(c: Context, orgId: string, userId: string, releaseId: string) {
        const scope = { orgId }
        const release = await store.getRelease(scope, releaseId)
        const project = release && (await store.getProject(release.projectId))
        if (!release || !project || project.orgId !== orgId) return notFound(c)
        // The database's clock judges the calendars and the overdue approvals, as when a run starts.
        let time = await readClocks()
        let read = project
        let judged = await judge(release, read, time)
        // A publish between the reads leaves the revision that was read superseded: the project is read again.
        for (let again = 1; !judged; again++) {
            const latest = await store.getProject(project.id)
            if (!latest || latest.orgId !== orgId) return notFound(c)
            if (latest.publishedRevisionId === read.publishedRevisionId) judged = INVALID
            // Published once more meanwhile: nothing is wrong with the configuration.
            else if (again > 1) return unread(c)
            else {
                read = latest
                time = await readClocks()
                judged = await judge(release, read, time)
            }
        }
        if ('refusal' in judged) return problem(c, judged.refusal)

        const now = clock.now()
        const [member] = await store.listApprovalCandidates(scope, project.id, now, userId)
        const held = member?.userId === userId ? liveRoles(member, now) : []
        const org = permissionsOfOrgRole(member?.userId === userId ? member.orgRole : '')
        const inProject = permissionsOfProjectRoles(held)
        const person: Person = {
            mayRun: org.has('action.run') || inProject.has('action.run'),
            configures: org.has('project.configure') || inProject.has('project.configure'),
            roles: projectRolesOf(held, org.has('org.manage')),
            email: member?.userId === userId ? member.verifiedEmail : null
        }
        /** What is said of the actions that are left out for their condition. */
        const unshown = new Set<string>()
        /** Those that nothing but another run may still refuse, to be asked of together. */
        const open: { offer: Offer; target: HoldTarget }[] = []
        const places = judged.places.flatMap(
            ({
                environment,
                blocked: unreadable,
                actions
            }): Omit<Answer['places'][number], 'lastSucceeded'>[] => {
                const mine = actions
                    .filter(({ offer, refused, tooLarge }) => {
                        if (person.configures) return true
                        if (offer.hidden) return false
                        // To everyone else the button is not there, as its condition cannot say it is (07 §8.1).
                        if (refused?.code !== 'run.unavailable') return true
                        // A value of the release that is too large is not a builder's to correct.
                        unshown.add(
                            tooLarge ? tooLargeSaid(tooLarge, 'An action is not shown.') : UNEVALUATED
                        )
                        return false
                    })
                    .map(({ action, offer, refused, target }): Offer => {
                        // Who can correct a condition is told of it, whether or not they may run the action.
                        const told = person.configures && refused?.code === 'run.unavailable'
                        const blocked = told ? refused : (refusedPerson(action, person) ?? refused)
                        const shown = { ...offer, blocked }
                        if (!shown.blocked) open.push({ offer: shown, target })
                        return shown
                    })
                // The place with no environment is there only where it has something to show.
                return environment || mine.length ? [{ environment, blocked: unreadable, actions: mine }] : []
            }
        )
        const holds = open.length
            ? await store.findReleaseHolds({
                  orgId,
                  projectId: project.id,
                  releaseId: release.id,
                  releaseRevision: release.revision,
                  now: time.databaseNow,
                  targets: open.map(({ target }) => target)
              })
            : []
        // Read anew, as the holds are: a run that has just ended shows at once.
        const succeeded = await store.findLastSucceeded(
            scope,
            project.id,
            places.flatMap(({ environment }) => environment?.id ?? [])
        )
        const last = new Map(succeeded.map((each) => [each.environmentId, succeededLast(each)]))
        for (const [at, { offer }] of open.entries()) {
            const held = holds[at]
            if (held) holdBack(offer, held)
        }

        return c.json({
            releaseId: release.id,
            releaseRevision: release.revision,
            configRevisionId: judged.revisionId,
            places: places.map((place) => ({
                ...place,
                lastSucceeded: (place.environment && last.get(place.environment.id)) ?? null
            })),
            incomplete: [judged.incomplete, ...unshown].filter(Boolean).join(' ') || null
        } satisfies Answer)
    }

    app.get('/releases/:releaseId/actions', describe(api.releaseActions))
    app.get('/releases/:releaseId/actions', async (c) => {
        c.header('cache-control', 'no-store')
        const allowed = await orgAccess(c, auth)
        if (!allowed.ok) return allowed.response
        const { orgId, session } = allowed.access
        if (!reads.take(session.user.id)) {
            return problem(
                c,
                {
                    status: 429,
                    code: 'rate_limited',
                    title: 'Too many reads',
                    detail: `You can read what a release offers ${ACTION_READS_PER_MINUTE} times a minute. Wait a minute, then load it again.`
                },
                { 'retry-after': '60' }
            )
        }

        try {
            // Grant's ids are lowercase; one typed in capitals is the same release.
            return await answer(c, orgId, session.user.id, c.req.param('releaseId').toLowerCase())
        } catch (error) {
            const errorName = error instanceof Error ? error.name : typeof error
            log?.error({ errorName }, 'could not read what can be run with a release')

            return unread(c)
        }
    })

    return app
}
