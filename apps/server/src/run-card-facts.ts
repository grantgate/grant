// SPDX-License-Identifier: Apache-2.0
// What a run's card is built from, read for the job that sends it (08 §6–§7): the run, its release, the
// configuration it was admitted on and the one published now, and the people it names. The reads are made one
// after another: a change made meanwhile raises the run's version, and queues a job of its own.

import { type ProjectConfig, parseConfig } from '@grantgate/config-model'
import {
    CALLBACK_STATUSES,
    type CardDecision,
    type CardPerson,
    type RunCardFacts,
    runWasSent,
    splitReportedWords
} from '@grantgate/core'
import type {
    ConfigStore,
    GuardedCallbackResultStore,
    ProjectRoleStore,
    ReleaseStore,
    RunReadStore,
    RunStore,
    ViewedRun
} from '@grantgate/db'
import { LEGACY_ACTOR } from './legacy-release-ready.ts'
import { eligibleApprovers } from './run-mine.ts'
import { accountOf, admittedConfigs, type RunViewPorts } from './run-view.ts'

export type RunCardStore = Pick<
    RunReadStore,
    'viewRun' | 'listRunDecisions' | 'readStatusChange' | 'listUserIdentities' | 'listDeploymentRuns'
> &
    Pick<RunStore, 'getRunAdmission' | 'listRunEvents'> &
    Pick<GuardedCallbackResultStore, 'getRunDetail' | 'databaseTime'> &
    Pick<ProjectRoleStore, 'listApprovalCandidates'> &
    Pick<ReleaseStore, 'getRelease' | 'getReleaseSummary'> &
    Pick<ConfigStore, 'getProject' | 'getPublished' | 'getRevision'>

export interface RunCardRead {
    /** Everything a card needs but where it goes (`placement`), when it is sent and Grant's address. */
    facts: Omit<RunCardFacts, 'placement' | 'now' | 'baseUrl'>
    published: { id: string; number: number }
    /** The project is archived: the card offers nothing to run. */
    archived: boolean
    /** When the run came to be as it is: the news of a card is told apart by it. */
    newsAt: Date
}

/**
 * Undefined when there is nothing to show of the run: it, its release or its project is gone, or nothing is
 * published. Throws when the published configuration cannot be read, as a release card does.
 *
 * `draw`: the facts are to draw a card with. Without it the release has no list of changes, which routes and
 * whether to send say nothing of, and which can be long.
 */
export async function readRunCard(
    store: RunCardStore,
    log: RunViewPorts['log'],
    orgId: string,
    runId: string,
    { draw = false }: { draw?: boolean } = {}
): Promise<RunCardRead | undefined> {
    const scope = { orgId }
    const run = await store.viewRun(scope, { id: runId })
    if (!run) return undefined

    const summary = await store.getReleaseSummary(scope, run.release.id)
    // Of a later build the card lists what the run kept, so that build's own list is not read.
    const listed = draw && summary && (run.releaseRevision ?? summary.revision) === summary.revision
    const release = listed
        ? await store.getRelease(scope, run.release.id)
        : summary && { ...summary, changes: [] }
    const project = await store.getProject(run.project.id)
    const published = await store.getPublished(run.project.id)

    if (!release || !project || !published || published.number === null) return undefined

    const config = parseConfig(published.document).config
    if (!config) throw new UnreadableConfig(project.slug)

    const admission = await store.getRunAdmission(scope, run.id)
    const detail = await store.getRunDetail(run.id)
    const admitted = await admittedConfigs({ store, log }, orgId)(run)
    const queued = Boolean(admission?.queuedAt)
    // Only to draw with: what was reported changes neither where a card goes nor whether one does.
    const ended = draw && CALLBACK_STATUSES.some((status) => status === run.status)
    const reported = ended ? await reportedWords(store, run.id, run.status) : undefined
    const expiry =
        draw && run.status === 'expired' ? await store.readStatusChange(scope, run.id, 'expired') : undefined
    const expiredBy = expiry?.payload.reason

    return {
        facts: {
            run: {
                id: run.id,
                number: run.number,
                status: run.status,
                source: run.source,
                actionId: run.actionId,
                environmentId: run.environmentId,
                releaseRevision: run.releaseRevision ?? release.revision,
                reason: run.reason,
                approvalsRequired: run.approvalsRequired,
                queued,
                expiresAt: run.expiresAt,
                sent: runWasSent({
                    callbackTokenHash: detail?.callbackTokenHash ?? null,
                    startedAt: run.startedAt
                }),
                externalUrl: run.externalRef?.url ?? null,
                result: run.result,
                startedAt: run.startedAt,
                finishedAt: run.finishedAt
            },
            people: await peopleOf(store, orgId, run, config, queued),
            release,
            deploymentRuns: await store.listDeploymentRuns(scope, project.id, [release.id]),
            snapshot: admission?.releaseSnapshot ?? null,
            project: { id: project.id, slug: project.slug, name: project.name },
            orgId,
            config,
            admitted: admitted ?? config,
            ...(reported && { reported }),
            ...(typeof expiredBy === 'string' && { expiredBy })
        },
        published: { id: published.id, number: published.number },
        archived: project.archived,
        newsAt: runNewsAt(run, admission?.queuedAt ?? null)
    }
}

/**
 * The title and note that the older release route last gave of this end of the run, by the run's history. A
 * report that says the run ended otherwise is left out whole: its words are about another outcome.
 */
async function reportedWords(store: RunCardStore, runId: string, status: string) {
    const events = await store.listRunEvents(runId)
    const last = events.findLast(
        ({ actor, payload }) =>
            actor === LEGACY_ACTOR && payload.status === status && payload.report !== undefined
    )
    const text = (value: unknown) => (typeof value === 'string' ? value : undefined)

    return last && splitReportedWords(text(last.payload.title), text(last.payload.note))
}

/** The published configuration of a project cannot be read, so no card of it can be rendered. */
export class UnreadableConfig extends Error {
    constructor(slug: string) {
        super(`The published configuration of ${slug} cannot be read, so its cards cannot be rendered.`)
        this.name = 'UnreadableConfig'
    }
}

/** A run that has ended tells of its end, one that runs of its start, one that waits of its last change. */
export function runNewsAt(run: ViewedRun, queuedAt: Date | null) {
    if (run.status === 'awaiting_approval') return run.updatedAt
    if (run.status === 'queued') return queuedAt ?? run.updatedAt
    if (run.status === 'running') return run.startedAt ?? run.updatedAt

    return run.finishedAt ?? run.updatedAt
}

async function peopleOf(
    store: RunCardStore,
    orgId: string,
    run: ViewedRun,
    config: ProjectConfig,
    queued: boolean
): Promise<RunCardFacts['people']> {
    const decisions = run.approvalsRequired
        ? (await store.listRunDecisions({ orgId }, run.id)).filter(({ kind }) => kind === 'standard')
        : []
    // Whoever brought it to the status it has: a person, for a run cancelled or finished by hand.
    const ended =
        run.finishedAt === null ? undefined : await store.readStatusChange({ orgId }, run.id, run.status)
    const enderId = ended && accountOf(ended.actor)
    const requesterId = accountOf(run.actorId)
    const accounts = [requesterId, enderId, ...decisions.map(({ approverId }) => approverId)]
    const known = new Map(
        (await store.listUserIdentities(accounts.filter((id) => id !== undefined))).map((account) => [
            account.id,
            account
        ])
    )
    const person = (id: string | undefined): CardPerson | null => {
        const account = id === undefined ? undefined : known.get(id)

        return account ? { id: account.id, name: account.name, email: account.email } : null
    }
    // Whether an approval still counts matters only until the run has had enough.
    const eligible =
        queued || decisions.length === 0 ? undefined : await eligibleApprovers(store, config, orgId, run)

    return {
        requester: person(requesterId),
        decisions: decisions.map(
            ({ approverId, decision, createdAt }): CardDecision => ({
                ...(person(approverId) ?? { id: null, name: null, email: null }),
                decision,
                at: createdAt,
                counts: queued || Boolean(eligible?.has(approverId))
            })
        ),
        endedBy: person(enderId)
    }
}
