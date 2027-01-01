// SPDX-License-Identifier: Apache-2.0
// What the signed-in person can do with a release now (.plan/08 §4.9, 12 §13): for each environment the
// actions its card would offer, and why one of them cannot be pressed. It only advises: nothing is written,
// and `POST /api/v1/runs` judges each start again. Who may configure the project can also read it by the
// open draft: what would be offered if that were published.

import { permissionsOfOrgRole, permissionsOfProjectRoles } from '@grantgate/auth'
import { type ConfigIssue, type ProjectConfig, parseConfig } from '@grantgate/config-model'
import {
    type Clock,
    type DeploymentRun,
    deploymentStamp,
    type LastSucceededRun,
    namesTeamsOnly,
    type ReleaseRecord,
    type RunHistoryRepository,
    type TooLarge,
    tooLargeSaid
} from '@grantgate/core'
import type {
    ConfigStore,
    ConnectionStore,
    GuardedCallbackResultStore,
    HoldTarget,
    ProjectRoleStore,
    ProjectRow,
    ReleaseStore,
    RunReadStore,
    RunStore
} from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import { type Context, Hono } from 'hono'
import { describe } from './api-docs.ts'
import { tooManyChecks } from './check-limit.ts'
import { configInvalid, TRIED_CONFIGS, type TriedConfig, triedConfig } from './config-tools.ts'
import { draftErrors } from './dry-run-checks.ts'
import { forbidden, type OrgAuth, orgAccess } from './org-access.ts'
import { problem } from './problem.ts'
import { type RateLimit, rateLimit } from './rate-limit.ts'
import * as api from './release-action-routes.docs.ts'
import { type Answer, type Offer, releaseOffers } from './release-offers.ts'
import { matchesRevisionHash } from './revision-hash.ts'
import {
    hasCalendarPolicy,
    inRunList,
    liveRoles,
    mayCancel,
    NEEDS_ACTION_RUN,
    projectRolesOf
} from './run-shared.ts'
import { shortCache } from './short-cache.ts'

export interface ReleaseActionOptions {
    auth: OrgAuth
    store: Pick<ConfigStore, 'getProject' | 'getRevision' | 'getOpenRevision' | 'getPublished'> &
        Pick<ProjectRoleStore, 'listApprovalCandidates'> &
        Pick<ConnectionStore, 'listConnectionKinds'> &
        Pick<ReleaseStore, 'getRelease'> &
        Pick<RunStore, 'findReleaseHolds'> &
        Pick<GuardedCallbackResultStore, 'databaseTime'> &
        Pick<RunReadStore, 'listDeploymentRuns'> &
        RunHistoryRepository
    clock: Clock
    /** The person's checks of a configuration (check-limit.ts), which judging a draft is one of. */
    checks: RateLimit
    log?: { error(fields: object, message: string): void }
}

/** A person's reads in a minute, to each server process: a page reads again while it is open. */
export const ACTION_READS_PER_MINUTE = 30

/** Said in place of an action that only a builder is told about: it names none, and counts none. */
const UNEVALUATED = said('incomplete.unevaluated', {
    message:
        'An action is not shown because its condition could not be evaluated. A project builder can correct it.'
})

/** The same where it is a value of the release that is too large to read, which the release can be sent without. */
function unshownFor(tooLarge: TooLarge) {
    return said(`incomplete.${tooLarge.advice ? 'too_large_release' : 'too_large_given'}`, {
        params: { field: tooLarge.field },
        message: tooLargeSaid(tooLarge, 'An action is not shown.')
    })
}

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
function refusedPerson(action: Action, person: Person): NonNullable<Offer['blockedForYou']> | undefined {
    if (!person.mayRun) {
        return {
            code: 'auth.forbidden',
            ...NEEDS_ACTION_RUN,
            permission: 'action.run'
        }
    }
    if (inRunList(action, person.roles, person.email)) return undefined

    return {
        code: 'run.not_in_run_list',
        ...said('run.not_in_run_list', {
            title: 'Not on the action’s run list',
            detail: 'Ask a project admin to allow your role or verified email in the action’s run guard. Team-only guards are not supported yet.'
        }),
        ...(namesTeamsOnly(action.guards.run) && { teamsOnly: true as const })
    }
}

/** Refuses the offers that another run holds back: its lock, or the action's rerun policy. */
function holdBack(offer: Offer, { lock, rerun }: Awaited<ReturnType<RunStore['findRunHolds']>>) {
    if (lock) {
        const { number } = lock
        offer.blocked = {
            code: 'run.lock_conflict',
            ...said('run.lock_conflict.wait', {
                params: { number },
                title: 'Another run holds the lock',
                detail: `Wait for run #${number} to end. If it has not been sent to your provider, ${mayCancel}.`
            }),
            holder: lock
        }
    } else if (rerun) {
        const { number } = rerun
        offer.blocked = {
            code: 'run.rerun_not_allowed',
            ...said('run.rerun_not_allowed.after', {
                params: { number },
                title: 'Rerun not allowed',
                detail: `The action’s rerun policy does not allow another run after run #${number}, of this release revision and environment.`
            }),
            blockedBy: rerun
        }
    }
}

export function releaseActionRoutes({ auth, store, clock, checks, log }: ReleaseActionOptions): Hono {
    const app = new Hono()
    const reads = rateLimit({ max: ACTION_READS_PER_MINUTE, windowMs: 60_000, clock })

    const conflict = (code: string, answer: { title: string; detail: string; words?: Words }) => ({
        refusal: { status: 409 as const, code, ...answer }
    })
    const archived = (project: ProjectRow) =>
        conflict(
            'project.archived',
            said('project.archived.run', {
                params: { slug: project.slug },
                title: 'Project archived',
                detail: `Project ${project.slug} is archived, so nothing can be run in it. Restore it first.`
            })
        )
    const INVALID = conflict(
        'run.invalid_config',
        said('run.invalid_config.published', {
            title: 'Published configuration is invalid',
            detail: 'Ask a project builder to fix and publish the configuration before running an action.'
        })
    )
    // Only what is the same for everyone: who asks, their roles and the runs are read anew each time.
    type Judged = Awaited<ReturnType<typeof judgeRevision>>['value'] | { patterns: ConfigIssue }
    const kept = shortCache<Judged>(clock)

    const notFound = (c: Context) =>
        problem(c, {
            status: 404,
            code: 'not_found',
            ...said('not_found.release_actions', {
                title: 'Not found',
                detail: 'There is no such release in this organization.'
            })
        })
    const unread = (c: Context) =>
        problem(
            c,
            {
                status: 503,
                code: 'run.snapshot_unavailable',
                ...said('run.snapshot_unavailable.offers', {
                    title: 'Could not read what can be run',
                    detail: 'Load the release again.'
                })
            },
            { 'retry-after': '1' }
        )

    /**
     * What the release offers by the project's published configuration, or why that cannot be said; null
     * where the revision the project points at is not the published one.
     */
    async function judge(release: ReleaseRecord, project: ProjectRow, time: Clocks) {
        if (project.archived) return archived(project)
        const revisionId = project.publishedRevisionId
        if (!revisionId) {
            return conflict(
                'project.not_published',
                said('project.not_published.actions', {
                    params: { slug: project.slug },
                    title: 'Project not published',
                    detail: `Project ${project.slug} has no published configuration, so there is nothing to run yet. Publish it first.`
                })
            )
        }
        // Every write to a release raises its row version, and every publish makes a new revision. A run
        // raises neither, so what the runs say of where the release is deployed is in the key too.
        const runs = await deploymentRunsOf(release, project)
        const key = [project.orgId, release.id, release.rowVersion, revisionId, deploymentStamp(runs)]

        return kept(key.join(' '), () => judgeRevision(release, project, revisionId, time, runs))
    }

    const deploymentRunsOf = (release: ReleaseRecord, { orgId, id }: ProjectRow) =>
        store.listDeploymentRuns({ orgId }, id, [release.id])

    /** The same by the open draft, which the builder may still change under the same revision. */
    async function judgeDraft(c: Context, userId: string, release: ReleaseRecord, project: ProjectRow) {
        if (project.archived) return archived(project)
        const read = await triedConfig(c, store, project, 'draft')
        if (!read.ok) return read
        const { config, revisionId, revision } = read
        // A key no published read has, as publishing keeps the revision: what was judged before the stored
        // revision was verified never answers for the published one.
        const runs = await deploymentRunsOf(release, project)
        const key = [
            project.orgId,
            release.id,
            release.rowVersion,
            revisionId,
            'draft',
            revision.draftVersion,
            deploymentStamp(runs)
        ].join(' ')
        // Judging one checks it, which counts with the person's other checks; one that is kept is not judged.
        if (!kept.holds(key) && !checks.take(userId)) return { ok: false, response: tooManyChecks(c) }

        return kept(key, async () => {
            const errors = await draftErrors(revision, project, clock.now(), { store })
            const patterns = errors.find(({ code }) => code === 'CFG-409')
            // It can't be published, and to try it would compile the patterns that were left out.
            if (patterns) return { value: { patterns }, until: Number.MAX_SAFE_INTEGER }
            const of = { revisionId, draftVersion: revision.draftVersion }

            // Read after the check, which can take seconds: the calendars are judged at this time.
            return judgement(release, config, project, of, await readClocks(), runs)
        })
    }

    /** The judgement of one revision, and until when it holds: 0 where there is none to keep. */
    async function judgeRevision(
        release: ReleaseRecord,
        project: ProjectRow,
        revisionId: string,
        time: Clocks,
        runs: readonly DeploymentRun[]
    ) {
        const scope = { orgId: project.orgId, projectId: project.id, exactId: true }
        const revision = await store.getRevision(revisionId, scope)
        if (revision?.status !== 'published') return { value: null, until: 0 }
        const config = matchesRevisionHash(revision) ? parseConfig(revision.document).config : undefined
        if (!config) return { value: INVALID, until: 0 }

        return judgement(release, config, project, { revisionId, draftVersion: null }, time, runs)
    }

    function judgement(
        release: ReleaseRecord,
        config: ProjectConfig,
        project: ProjectRow,
        of: { revisionId: string; draftVersion: number | null },
        { asked, databaseNow }: Clocks,
        deploymentRuns: readonly DeploymentRun[]
    ) {
        const offers = releaseOffers({
            release,
            config,
            project,
            deploymentRuns,
            now: clock.now(),
            calendarNow: databaseNow,
            draft: of.draftVersion !== null
        })
        // Only under a calendar policy does the judgement stop holding at a time of its own, which the
        // database's clock tells: what is left of it is counted on the app's.
        const until = config.environments.some(hasCalendarPolicy)
            ? asked + (offers.validUntil - databaseNow.getTime())
            : Number.MAX_SAFE_INTEGER

        return { value: { ...of, ...offers }, until }
    }

    async function readClocks(): Promise<Clocks> {
        const asked = clock.now().getTime()

        return { asked, databaseNow: await store.databaseTime() }
    }

    async function personIn(orgId: string, projectId: string, userId: string): Promise<Person> {
        const now = clock.now()
        const [found] = await store.listApprovalCandidates({ orgId }, projectId, now, userId)
        const member = found?.userId === userId ? found : undefined
        const held = member ? liveRoles(member, now) : []
        const org = permissionsOfOrgRole(member?.orgRole ?? '')
        const inProject = permissionsOfProjectRoles(held)

        return {
            mayRun: org.has('action.run') || inProject.has('action.run'),
            configures: org.has('project.configure') || inProject.has('project.configure'),
            roles: projectRolesOf(held, org.has('org.manage')),
            email: member?.verifiedEmail ?? null
        }
    }

    async function answer(c: Context, orgId: string, userId: string, releaseId: string, which: TriedConfig) {
        const scope = { orgId }
        const release = await store.getRelease(scope, releaseId)
        const project = release && (await store.getProject(release.projectId))
        if (!release || !project || project.orgId !== orgId) return notFound(c)
        // A draft is its builders': no one else is told anything of it, not even whether there is one.
        const byDraft = which === 'draft'
        const cannotReadDraft = () =>
            forbidden(
                c,
                'project.configure',
                `Your roles in this organization and in project ${project.slug} cannot read what its draft offers. Ask a project admin for the builder role, or leave config out to read by the published configuration.`
            )
        if (byDraft && !(await personIn(orgId, project.id, userId)).configures) return cannotReadDraft()
        // The database's clock judges the calendars and the overdue approvals, as when a run starts.
        let time = await readClocks()
        let read = project
        let judged = byDraft ? await judgeDraft(c, userId, release, read) : await judge(release, read, time)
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
        // Judging a draft can take seconds: its holds are read at the time after that, and who has lost the
        // draft meanwhile is not told.
        if (byDraft) time = await readClocks()
        const reader = byDraft ? await personIn(orgId, project.id, userId) : undefined
        if (reader && !reader.configures) return cannotReadDraft()
        if ('response' in judged) return judged.response
        if ('refusal' in judged) return problem(c, judged.refusal)
        if ('patterns' in judged) {
            return configInvalid(
                c,
                'The patterns of the draft are over what a configuration may have, so nothing was tried against it. Correct this first.',
                [judged.patterns]
            )
        }

        const person = reader ?? (await personIn(orgId, project.id, userId))
        /** What is said of the actions that are left out for their condition, each once. */
        const unshown = new Map<string, Words>()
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
                        const { message, words } = tooLarge ? unshownFor(tooLarge) : UNEVALUATED
                        unshown.set(message, words)
                        return false
                    })
                    .map(({ action, offer, refused, target }): Offer => {
                        const yours = refusedPerson(action, person)
                        // Who can correct a condition is told of it, whether or not they may run the action.
                        const told = person.configures && refused?.code === 'run.unavailable'
                        const blocked = told ? refused : (yours ?? refused)
                        // A draft is read to try it: what it refuses everyone with is told whoever reads,
                        // and what refuses the reader beside that, not in its place.
                        const shown = byDraft
                            ? { ...offer, blocked: refused, blockedForYou: yours ?? null }
                            : { ...offer, blocked }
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

        const { incomplete, incompleteWords = [] } = judged
        const short = [incomplete, ...unshown.keys()].filter(Boolean).join(' ')

        return c.json({
            releaseId: release.id,
            releaseRevision: release.revision,
            configRevisionId: judged.revisionId,
            draftVersion: judged.draftVersion,
            places: places.map((place) => ({
                ...place,
                lastSucceeded: (place.environment && last.get(place.environment.id)) ?? null
            })),
            incomplete: short || null,
            ...(short && { incompleteWords: [...incompleteWords, ...unshown.values()] })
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
                    ...said('rate_limited.release_actions', {
                        params: { max: ACTION_READS_PER_MINUTE },
                        title: 'Too many reads',
                        detail: `You can read what a release offers ${ACTION_READS_PER_MINUTE} times a minute. Wait a minute, then load it again.`
                    })
                },
                { 'retry-after': '60' }
            )
        }

        const asked = c.req.query('config') ?? 'published'
        const which = TRIED_CONFIGS.find((each) => each === asked)
        if (!which) {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                title: 'No such configuration',
                detail: 'Set config to draft or published, or leave it out for the published one.'
            })
        }

        try {
            // Grant's ids are lowercase; one typed in capitals is the same release.
            const releaseId = c.req.param('releaseId').toLowerCase()
            return await answer(c, orgId, session.user.id, releaseId, which)
        } catch (error) {
            const errorName = error instanceof Error ? error.name : typeof error
            log?.error({ errorName }, 'could not read what can be run with a release')

            return unread(c)
        }
    })

    return app
}
