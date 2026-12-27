// SPDX-License-Identifier: Apache-2.0
// What waits for the person who reads the front page: runs and configuration changes they may approve, runs
// they may finish, and runs of theirs that failed or make no progress. Whether a run waits for them is judged
// by the functions the approve and finish routes judge by, with nothing written.

import { resultModeOf } from '@grantgate/config-model'
import { readChecklist } from '@grantgate/connector-manual'
import type { Clock, IdGenerator } from '@grantgate/core'
import type { ConfigStore, ListedRun, ProjectRoleStore, RunReadStore, StoredRunDetail } from '@grantgate/db'
import { inProject, type OrgAccess } from './org-access.ts'
import { evaluateRunDecision, type RunDecisionReads } from './run-decision.ts'
import { ATTEMPTS, madeOnce } from './run-mine.ts'
import { accountOf, admittedConfigs, personView, type RunViewPorts, runView } from './run-view.ts'
import { evaluateRunWork, type RunWorkReads } from './run-work.ts'

export const NEEDS_SHOWN = 50
/** How many of the runs that wait for approval are looked at, the longest waiting first. */
export const WAITING_READ = 500
/** How many of those, in projects where the reader may approve, are judged. */
export const WAITING_JUDGED = 100
/** How many unfinished runs are read for those finished by hand, the oldest first. */
export const ACTIVE_READ = 1000
/**
 * How many are looked at, the oldest first: of those running that a role of the reader's could let them
 * finish, and of the reader's own.
 */
export const ACTIVE_LOOKED = 200
export const STALLED_AFTER_MS = 15 * 60_000
export const FAILED_WITHIN_MS = 24 * 60 * 60_000
/** A run ends within the longest wait for approval (30 days) and timeout (7 days) of when it was asked for. */
const ASKED_WITHIN_MS = 38 * 24 * 60 * 60_000

export interface NeedsPorts {
    store: Pick<
        RunReadStore,
        'listWaitingRuns' | 'listActiveRuns' | 'listFailedRunsBy' | 'readRunEvents' | 'listUserNames'
    > &
        Pick<ConfigStore, 'listPendingRevisions'> &
        Pick<ProjectRoleStore, 'projectRolesOf'> &
        RunDecisionReads &
        RunWorkReads &
        RunViewPorts['store']
    clock: Clock
    ids: IdGenerator
    log: RunViewPorts['log']
}

type Found =
    | { kind: 'approval' | 'hand_work' | 'failed' | 'stalled'; since: Date; run: ListedRun }
    | {
          kind: 'config_approval'
          since: Date
          project: { id: string; slug: string; name: string }
          revisionId: string
          submittedBy: string | null
      }

/** The reads that the judging of one run shares with that of the next, each made once. */
function shared(store: NeedsPorts['store']): NeedsPorts['store'] {
    const once = madeOnce(store)

    return {
        ...store,
        databaseTime: once(store.databaseTime),
        getRevision: once(store.getRevision),
        getRunDecisionRevision: once(store.getRunDecisionRevision),
        listApprovalCandidates: once(store.listApprovalCandidates),
        getReleaseSummary: once(store.getReleaseSummary),
        projectRolesOf: once(store.projectRolesOf)
    }
}

/** What the collectors of one request share: its reads, what a project allows the reader, and its configs. */
function reading(ports: NeedsPorts, access: OrgAccess) {
    const store = shared(ports.store)
    // One time for the request, so that the roles held in a project are read once.
    const now = ports.clock.now()
    const scope = { orgId: access.orgId }

    const configOf = admittedConfigs({ store, log: ports.log }, access.orgId)

    return {
        ports,
        access,
        store,
        configOf,
        in: (projectId: string) => inProject(access, store, projectId, now),
        /**
         * Whether anything they hold could let them finish this run: without it, nothing about the run is
         * theirs to hear of. An organization admin's role does, as does any project role but `viewer`, which
         * only reads: its holder finishes where a checklist names viewers.
         */
        async couldFinish(run: ListedRun) {
            if (access.permissions.has('org.manage')) return true
            const held = await store.projectRolesOf(scope, run.project.id, access.session.user.id, now)
            if (held.some((role) => role !== 'viewer')) return true
            if (!held.length) return false
            const action = (await configOf(run))?.actions.find(({ id }) => id === run.actionId)
            const read = action && readChecklist(action.executor.config)
            const named = read?.ok ? read.checklist.completedBy : []

            return Array.isArray(named) && named.includes('viewer')
        }
    }
}

type Reading = ReturnType<typeof reading>

/** Nothing could be said of a run: it is left out, and the list says that it is not whole. */
const UNREAD = Symbol('unread')

/**
 * Whether an error is what a damaged row throws: text that is no JSON, or a time that is none. Any other
 * failure is the request's, so that a database that stops answering is not taken for an empty list.
 */
const damaged = (error: unknown) => error instanceof SyntaxError || error instanceof RangeError

/** What `work` finds of one run. A damaged one must not take the others with it. */
async function ofRun<Found>({ ports }: Reading, run: ListedRun, work: () => Promise<Found>) {
    try {
        return await work()
    } catch (error) {
        if (!damaged(error)) throw error
        // Not the message: what could not be parsed is quoted in it.
        const at = { runId: run.id, projectId: run.project.id, cause: (error as Error).name }
        ports.log.error(at, 'a run could not be read for what needs a person, so the list leaves it out')

        return UNREAD
    }
}

/**
 * What `judge` says of a run, asked again with fresh reads while the run or what is published moves under it.
 * Nothing where it still moves, or its configuration cannot be verified.
 */
async function settled<Judged extends { kind: string; problem?: { code: string } }>(
    { ports }: Reading,
    run: ListedRun,
    first: NeedsPorts['store'],
    judge: (store: NeedsPorts['store']) => Promise<Judged>
): Promise<Exclude<Judged, { kind: 'moved' }> | typeof UNREAD> {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const judged = await judge(attempt === 0 ? first : shared(ports.store))
        if (judged.kind === 'moved') continue

        if (judged.problem?.code === 'run.invalid_config') {
            const at = { runId: run.id, projectId: run.project.id }
            ports.log.error(
                at,
                'a run could not be verified, so the list of what needs a person leaves it out'
            )

            return UNREAD
        }

        return judged as Exclude<Judged, { kind: 'moved' }>
    }

    return UNREAD
}

/** The runs that wait for an approval this person may give, other than those they asked for. */
async function toApprove(request: Reading): Promise<[Found[], boolean]> {
    const { ports, access, store } = request
    const { clock, ids } = ports
    const waiting = await ports.store.listWaitingRuns({ orgId: access.orgId }, WAITING_READ + 1)
    const own = `user:${access.session.user.id}`
    const theirs: ListedRun[] = []

    // Left out before the limit, so that what they cannot approve takes no place from what they can.
    for (const run of waiting.slice(0, WAITING_READ)) {
        if (run.actorId === own) continue
        if ((await request.in(run.project.id)).permissions.has('run.approve')) theirs.push(run)
    }
    let whole = waiting.length <= WAITING_READ && theirs.length <= WAITING_JUDGED
    const found: Found[] = []

    for (const run of theirs.slice(0, WAITING_JUDGED)) {
        const vote = { decision: 'approved', comment: null } as const
        const judged = await ofRun(request, run, () =>
            settled(request, run, store, (reads) =>
                evaluateRunDecision({ store: reads, clock, ids }, access, run.id, vote)
            )
        )

        if (judged === UNREAD) whole = false
        // A step-up is theirs to meet.
        else if (
            judged.kind === 'ready' ||
            (judged.kind === 'refused' && judged.problem.code === 'auth.step_up_required')
        ) {
            found.push({ kind: 'approval', since: run.createdAt, run })
        }
    }

    return [found, !whole]
}

/** The configuration changes that wait for someone who may publish and has not written them. */
async function toPublish(request: Reading): Promise<[Found[], boolean]> {
    const { ports, access } = request
    const userId = access.session.user.id
    const found: Found[] = []
    let whole = true

    for (const revision of await ports.store.listPendingRevisions({ orgId: access.orgId })) {
        const { id: revisionId, project, editors, submittedAt: since, submittedBy } = revision

        // Before what is wrong with it: one they could not publish says nothing of their list.
        if (!(await request.in(project.id)).permissions.has('project.publish')) continue
        if (editors === null || Number.isNaN(since.getTime())) {
            const at = { projectId: project.id, revisionId }
            ports.log.error(at, 'a revision that waits for approval cannot be read, so it is not listed')
            whole = false
        } else if (!editors.includes(userId)) {
            found.push({ kind: 'config_approval', since, project, revisionId, submittedBy })
        }
    }

    return [found, !whole]
}

/** When the reconciler last heard about a run: its last write, where its last look had an answer. */
function answeredAt(run: StoredRunDetail | undefined) {
    const check = run?.executorState?.statusCheck as { providerStatus?: unknown; error?: unknown } | undefined

    return check?.providerStatus !== undefined && !check.error ? run?.updatedAt : undefined
}

/** Whether a person says how this run ends; unread where its configuration cannot be. */
async function byHand({ configOf }: Reading, run: ListedRun) {
    const config = await configOf(run)
    if (!config && run.configRevisionId !== null) return UNREAD
    const action = config?.actions.find(({ id }) => id === run.actionId)

    return !!action && resultModeOf(action) === 'manual'
}

/** Whether what is published still has the action of a run. */
async function published({ store, configOf }: Reading, { id, project, actionId }: ListedRun) {
    const revisionId = (await store.getProject(project.id))?.publishedRevisionId
    const config = revisionId ? await configOf({ id, project, configRevisionId: revisionId }) : undefined

    return !!config?.actions.some((action) => action.id === actionId)
}

/** Whether a running run waits for this person to finish it by hand. */
async function waitsForHand(request: Reading, run: ListedRun): Promise<boolean | typeof UNREAD> {
    const { access, store } = request
    const manual = await byHand(request, run)
    if (manual !== true) return manual
    const finish = (to: 'succeeded' | 'failed') =>
        settled(request, run, store, (reads) =>
            evaluateRunWork(reads, access, run.id, { kind: 'finish', to })
        )
    const success = await finish('succeeded')
    if (success === UNREAD) return UNREAD
    // What is left to tick is work that waits for them too.
    if (success.kind === 'ready') return true
    if (success.kind !== 'refused') return false
    if (success.problem.code === 'run.checklist_incomplete') return true
    if (await published(request, run)) return false
    // Its action is gone, so it may never succeed: whoever may still end it as failed is to free its lock.
    const failure = await finish('failed')

    return failure === UNREAD ? UNREAD : failure.kind === 'ready'
}

/** The running runs a person finishes by hand, where this person may. */
async function toFinish(request: Reading): Promise<[Found[], boolean]> {
    const { ports, access } = request
    const scope = { orgId: access.orgId }
    const active = await ports.store.listActiveRuns(scope, ACTIVE_READ + 1, { oldestFirst: true })
    const running: ListedRun[] = []

    // Left out before the count, so that runs they can do nothing with say nothing of this list.
    for (const run of active.slice(0, ACTIVE_READ)) {
        if (run.status === 'running' && (await request.couldFinish(run))) running.push(run)
    }
    let whole = active.length <= ACTIVE_READ && running.length <= ACTIVE_LOOKED
    const found: Found[] = []

    for (const run of running.slice(0, ACTIVE_LOOKED)) {
        const waits = await ofRun(request, run, () => waitsForHand(request, run))

        if (waits === UNREAD) whole = false
        else if (waits) found.push({ kind: 'hand_work', since: run.startedAt ?? run.createdAt, run })
    }

    return [found, !whole]
}

/** This person's unfinished runs that Grant has heard nothing about for a while. */
async function stalled(request: Reading): Promise<[Found[], boolean]> {
    const { ports, access } = request
    const scope = { orgId: access.orgId }
    const which = { actorId: `user:${access.session.user.id}`, oldestFirst: true }
    const own = await ports.store.listActiveRuns(scope, ACTIVE_LOOKED + 1, which)
    const quiet = ports.clock.now().getTime() - STALLED_AFTER_MS
    let whole = own.length <= ACTIVE_LOOKED
    const found: Found[] = []

    for (const run of own.slice(0, ACTIVE_LOOKED)) {
        const since = await ofRun(request, run, async () => {
            // One a person finishes waits for that person: it is not stuck.
            const manual = run.status === 'running' && (await byHand(request, run))
            if (manual !== false) return manual === UNREAD ? UNREAD : undefined
            const [last] = await ports.store.readRunEvents(scope, run.id, { last: 1 })
            let heard = last?.createdAt ?? run.createdAt

            // A status check that finds nothing new writes no event, only the run.
            if (heard.getTime() < quiet && run.updatedAt > heard) {
                const answered = answeredAt(await ports.store.getRunDetail(run.id))
                if (answered && answered > heard) heard = answered
            }

            return heard.getTime() < quiet ? heard : undefined
        })

        if (since === UNREAD) whole = false
        else if (since) found.push({ kind: 'stalled', since, run })
    }

    return [found, !whole]
}

/** This person's runs that were recorded as failed in the last day, the longest ago first. */
async function failed({ store, clock }: NeedsPorts, access: OrgAccess): Promise<[Found[], boolean]> {
    const now = clock.now().getTime()
    const bounds = {
        since: new Date(now - FAILED_WITHIN_MS),
        createdSince: new Date(now - ASKED_WITHIN_MS),
        limit: NEEDS_SHOWN + 1
    }
    const actor = `user:${access.session.user.id}`
    const runs = await store.listFailedRunsBy({ orgId: access.orgId }, actor, bounds)
    const found = runs
        .slice(0, NEEDS_SHOWN)
        // Since Grant knew of it: a provider may be heard from long after its own time.
        .map((run): Found => ({ kind: 'failed', since: run.updatedAt, run }))

    return [found, runs.length > NEEDS_SHOWN]
}

/** What an item is of: a run that moved between two collectors is one, as the later of them found it. */
const subject = (item: Found) => (item.kind === 'config_approval' ? item.revisionId : item.run.id)

/** The longest waiting first, as the API gives them. */
export async function needsYou(ports: NeedsPorts, access: OrgAccess) {
    const request = reading(ports, access)
    const collected: [Found[], boolean][] = []

    for (const collect of [toApprove, toPublish, toFinish, stalled]) collected.push(await collect(request))
    collected.push(await failed(ports, access))
    const once = new Map(collected.flatMap(([found]) => found.map((item) => [subject(item), item] as const)))
    const all = [...once.values()].sort((a, b) => a.since.getTime() - b.since.getTime())
    let whole = all.length <= NEEDS_SHOWN && !collected.some(([, cut]) => cut)
    const shown = all.slice(0, NEEDS_SHOWN)
    const accounts = shown.flatMap((item) => {
        if (item.kind === 'config_approval') return item.submittedBy ?? []
        return accountOf(item.run.actorId) ?? []
    })
    const names = new Map((await ports.store.listUserNames(accounts)).map(({ id, name }) => [id, name]))
    const items = []

    for (const item of shown) {
        if (item.kind === 'config_approval') {
            const { kind, project, revisionId, submittedBy } = item
            const by = submittedBy === null ? null : personView(submittedBy, names)
            items.push({ kind, since: item.since.toISOString(), project, revisionId, submittedBy: by })
        } else {
            const view = await ofRun(request, item.run, async () => ({
                since: item.since.toISOString(),
                run: runView(item.run, await request.configOf(item.run), names)
            }))
            if (view === UNREAD) whole = false
            else items.push({ kind: item.kind, ...view })
        }
    }

    return { items, more: !whole }
}
