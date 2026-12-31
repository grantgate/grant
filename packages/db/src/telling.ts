// SPDX-License-Identifier: Apache-2.0
// Where "something changed" is caught (09 §10): around the store, so that what a job writes is told like what
// a request writes. A method tells once it has resolved, which is after its commit. Every method is placed in
// `TOLD`, which the type of the store holds to being all of them.

import type { Change, ChangeFeed } from '@grantgate/core'
import type { RunDecisionStore } from './run-decision.ts'
import type { RunWorkStore } from './run-work.ts'
import type { GuardedCallbackResultStore, Store } from './store.ts'

type Stores = Store & GuardedCallbackResultStore & RunDecisionStore & RunWorkStore
type Method = Exclude<keyof Stores, 'authDatabase'>
type Asked<K extends Method> = Stores[K] extends (...args: infer A) => unknown ? A : never
type Answer<K extends Method> = Stores[K] extends (...args: never[]) => Promise<infer R> ? R : never

/** What a write answered; undefined where it threw, and so may or may not have committed. */
type Done<V> = { answer: V } | undefined
type Tells<K extends Method> = (args: Asked<K>, done: Done<Answer<K>>) => readonly Change[]

/**
 * `reads` writes nothing. `quiet` writes what no page follows: claims, jobs, what was last sent to a chat,
 * and what only one person's own request changes. Those must tell nothing, or a busy worker would have every
 * open page read again all day.
 */
type Placed = { [K in Method]: 'reads' | 'quiet' | Tells<K> }

/** `change`, unless the write answered that it wrote nothing. A change too many costs one reading. */
const unless = <V>(done: Done<V>, wrote: (answer: V) => boolean, change: Change): Change[] =>
    !done || wrote(done.answer) ? [change] : []

const yes = (answer: boolean) => answer
const run = (runId: string): Change => ({ kind: 'run', runId })
const release = (orgId: string, releaseId: string): Change => ({ kind: 'release', orgId, releaseId })
const draft = (revisionId: string): Change => ({ kind: 'draft', revisionId })
/** The runs a write ended on its way, whatever became of what it was asked for. */
const ended = (ids: string[] | undefined) => (ids ?? []).map(run)

const TOLD: Placed = {
    // Runs: their status, their approvals and what is written under them. Locks and deployments are read
    // from runs, and so are told with them.
    createRun: ([made], done) => [
        ...unless(done, (answer) => answer.created, run(made.id)),
        ...ended(done?.answer.expired)
    ],
    transition: ([change], done) => {
        // The reconciler writes a run it has only looked at: neither its status moves nor is an event written.
        const moved = change.from.some((from) => from !== change.to) || Boolean(change.events?.length)

        return moved || change.shown ? unless(done, yes, run(change.id)) : []
    },
    appendRunEvent: ([runId], done) => unless(done, yes, run(runId)),
    commitRunApproval: ([, input], done) => unless(done, yes, run(input.runId)),
    completeRunApproval: ([, input], done) =>
        unless(done, (answer) => answer === 'recorded', run(input.runId)),
    commitRunRejection: ([, input], done) => unless(done, yes, run(input.runId)),
    commitRunCancellation: ([, input], done) => unless(done, yes, run(input.runId)),
    commitChecklistTick: ([, input], done) =>
        unless(done, (answer) => answer === 'recorded', run(input.runId)),
    commitRunFinish: ([, input], done) => unless(done, yes, run(input.runId)),
    // One that threw may have committed, and cannot name what it ended.
    expireDueApprovals: (_, done) => (done ? ended(done.answer) : [{ kind: 'reset' }]),
    expireRunApproval: ([, id], done) => unless(done, yes, run(id)),
    expireRunApprovalForReplay: ([, evidence], done) => unless(done, yes, run(evidence.runId)),
    commitCallbackResult: ([input], done) => unless(done, yes, run(input.runId)),
    commitCallbackStart: ([input], done) => unless(done, yes, run(input.runId)),
    appendCallbackEvent: ([input], done) => unless(done, (answer) => answer === 'added', run(input.runId)),
    recordCallbackMismatch: ([input], done) => unless(done, yes, run(input.runId)),

    // Releases.
    createRelease: ([made], done) => unless(done, (answer) => answer.created, release(made.orgId, made.id)),
    updateRelease: ([scope, update], done) => [
        ...unless(done, (answer) => answer !== undefined, release(scope.orgId, update.id)),
        ...ended(done?.answer?.expired)
    ],
    addExternalResult: ([scope, releaseId], done) => unless(done, yes, release(scope.orgId, releaseId)),

    // Configuration.
    publish: ([revision], done) => [
        ...unless(done, (answer) => answer.published, { kind: 'config', revisionId: revision.id }),
        ...ended(done?.answer.published ? done.answer.expired : undefined)
    ],
    openDraft: ([opened], done) => unless(done, (answer) => answer.created, draft(opened.id)),
    saveDraft: ([save], done) => unless(done, (answer) => answer !== undefined, draft(save.id)),
    discardDraft: ([id], done) => unless(done, yes, draft(id)),
    requestApproval: ([id], done) => unless(done, yes, draft(id)),
    rejectApproval: ([id], done) => unless(done, yes, draft(id)),

    // Who may see what.
    setProjectRoles: ([scope, write], done) =>
        unless(done, (answer) => answer.changed, {
            kind: 'access',
            orgId: scope.orgId,
            userId: write.userId
        }),

    // Jobs, claims and what was sent to a chat.
    enqueue: 'quiet',
    claimJobs: 'quiet',
    completeJob: 'quiet',
    failJob: 'quiet',
    deferJob: 'quiet',
    amendJob: 'quiet',
    pruneJobs: 'quiet',
    leaseCardMessage: 'quiet',
    markCardSend: 'quiet',
    recordCardMessage: 'quiet',
    releaseCardMessage: 'quiet',
    redrawIfRestored: 'quiet',
    markRunCard: 'quiet',
    runCardsSince: 'quiet',

    // Pages that none of this is followed on (and the audit log stays still while it is read).
    recordAuditEvent: 'quiet',
    createProject: 'quiet',
    renameProject: 'quiet',
    setProjectArchived: 'quiet',
    createConnection: 'quiet',
    updateConnection: 'quiet',
    deleteConnection: 'quiet',
    recordConnectionStatus: 'quiet',
    createApiToken: 'quiet',
    revokeApiToken: 'quiet',
    touchApiToken: 'quiet',
    saveSetupToken: 'quiet',
    completeSetup: 'quiet',
    saveLegacyShimSetting: 'quiet',
    writeOrgSecret: 'quiet',
    writeProjectSecret: 'quiet',
    deleteProjectSecret: 'quiet',
    unsentRunDocuments: 'reads',
    close: 'quiet',

    databaseTime: 'reads',
    connectionChannels: 'reads',
    connectionUsages: 'reads',
    connectionsToCheck: 'reads',
    findApiTokenByHash: 'reads',
    findLastSucceeded: 'reads',
    findOrganizationBySlug: 'reads',
    findProject: 'reads',
    findRelease: 'reads',
    findReleaseHolds: 'reads',
    findRunHolds: 'reads',
    findRunRequest: 'reads',
    getAuditEvent: 'reads',
    getConnection: 'reads',
    getDispatchState: 'reads',
    getInboundConnection: 'reads',
    getLegacyShimSetting: 'reads',
    getOpenRevision: 'reads',
    getProject: 'reads',
    getPublished: 'reads',
    getRelease: 'reads',
    getReleaseNewsAt: 'reads',
    getReleaseSummary: 'reads',
    getRevision: 'reads',
    getRun: 'reads',
    getRunAdmission: 'reads',
    getRunApprovalDecision: 'reads',
    getRunDecisionRevision: 'reads',
    getRunDetail: 'reads',
    getRunPeople: 'reads',
    getSetupState: 'reads',
    hasOpenJob: 'reads',
    listActiveRuns: 'reads',
    listApiTokens: 'reads',
    listApprovalCandidates: 'reads',
    listAuditEvents: 'reads',
    listAuditNames: 'reads',
    listCardMessages: 'reads',
    listConnectionKinds: 'reads',
    listConnections: 'reads',
    listDueRunCards: 'reads',
    listDueRuns: 'reads',
    listEnvironments: 'reads',
    listFailedRunsBy: 'reads',
    listJobs: 'reads',
    listLatestReleases: 'reads',
    listDeploymentRuns: 'reads',
    listNewestRuns: 'reads',
    listPendingRevisions: 'reads',
    listPlaceRuns: 'reads',
    listProjectAccessPeople: 'reads',
    listProjectRoles: 'reads',
    listProjectSecrets: 'reads',
    listProjects: 'reads',
    projectsKeeping: 'reads',
    listProjectsByChannel: 'reads',
    listReleaseEvents: 'reads',
    listReleases: 'reads',
    listReportableRuns: 'reads',
    listRequesters: 'reads',
    listRevisions: 'reads',
    listRunDecisions: 'reads',
    listRunEvents: 'reads',
    listRunStandardApprovers: 'reads',
    listRuns: 'reads',
    listUserIdentities: 'reads',
    listUserNames: 'reads',
    listWaitingRuns: 'reads',
    memberByEmail: 'reads',
    memberByVerifiedEmail: 'reads',
    pageRevisionHistory: 'reads',
    projectRolesOf: 'reads',
    readConnectionSecret: 'reads',
    readOrgSecret: 'reads',
    readProjectSecret: 'reads',
    readProjections: 'reads',
    readRunEvents: 'reads',
    readStatusChange: 'reads',
    secretKekIds: 'reads',
    viewRun: 'reads'
}

/** The store as it is, with each write that pages follow told to `feed` once it has committed. */
export function telling<S extends Stores>(store: S, feed: Pick<ChangeFeed, 'tell'>): S {
    const writes: Record<string, unknown> = {}

    for (const [name, placed] of Object.entries(TOLD)) {
        if (typeof placed !== 'function') continue
        const write = store[name as Method] as (...args: unknown[]) => Promise<unknown>
        const tells = placed as (args: unknown[], done: Done<unknown>) => readonly Change[]
        // The sweep comes round every few seconds: while it goes on failing, it is told once.
        let failing = false
        const tell = (args: unknown[], done: Done<unknown>) => {
            const again = name === 'expireDueApprovals' && !done && failing
            failing = !done
            if (again) return

            try {
                for (const change of tells(args, done)) feed.tell(change)
            } catch {
                // A hint is no part of the write, and never fails it.
            }
        }

        writes[name] = async (...args: unknown[]) => {
            let answer: unknown
            try {
                answer = await write.apply(store, args)
            } catch (error) {
                tell(args, undefined)
                throw error
            }
            tell(args, { answer })

            return answer
        }
    }

    return { ...store, ...writes }
}
