// SPDX-License-Identifier: Apache-2.0
// Which environments a release has reached, derived from its runs each time it is asked. Only runs that were,
// or may have been, sent count: the store reads those alone (`listDeploymentRuns`). Rules guard with it, so
// wherever there is doubt an environment does not say `succeeded`.

import {
    type Action,
    type ProjectConfig,
    type RunStatus,
    TERMINAL_RUN_STATUSES
} from '@grantgate/config-model'
import { coversActionTarget } from './action-rules.ts'

/**
 * A run of a release that counts: of those of one environment, action and build, the one that happened last.
 * One that goes on is later than every ended one; ended ones go by when they ended, then by number.
 */
export interface DeploymentRun {
    releaseId: string
    environmentId: string
    actionId: string
    /** The build of the release it was asked for; null where that was not kept. */
    releaseRevision: number | null
    number: number
    status: RunStatus
    finishedAt: Date | null
}

/** What `release.deployments.<environment>` holds. All null where this build has not been there. */
export interface Deployment {
    status: RunStatus | null
    runNumber: number | null
    finishedAt: Date | null
}

/** One entry for every environment of the configuration. */
export type Deployments = Readonly<Record<string, Deployment>>

const NOWHERE: Deployment = Object.freeze({ status: null, runNumber: null, finishedAt: null })

const goesOn = ({ status }: DeploymentRun) =>
    !(TERMINAL_RUN_STATUSES as readonly RunStatus[]).includes(status)

/** The later first, as `DeploymentRun` orders them. */
const byLast = (left: DeploymentRun, right: DeploymentRun) =>
    Number(goesOn(right)) - Number(goesOn(left)) ||
    (right.finishedAt?.getTime() ?? 0) - (left.finishedAt?.getTime() ?? 0) ||
    right.number - left.number

/**
 * What one environment has come to, from the runs there of one release by the actions that deploy. The run
 * that happened last says whether this build is what was last there. Where an action that can still be run
 * there has, for this build, a run there that did not succeed and none since, the environment is that run's:
 * the success of another action does not cover a deploy that failed. An action no longer configured, or no
 * longer there for this release in this environment, is judged by what happened last alone: nothing could
 * run it again, so it cannot hold the environment back for good.
 */
function deploymentOf(runs: DeploymentRun[], revision: number, actions: ReadonlySet<string>): Deployment {
    runs.sort(byLast)
    const [last] = runs
    if (last?.releaseRevision !== revision) return NOWHERE

    // In order, so the first of an action is its latest of this build.
    const judged = new Set<string>()
    const unsuccessful = runs.find((run) => {
        if (run.releaseRevision !== revision || judged.has(run.actionId)) return false
        judged.add(run.actionId)

        return actions.has(run.actionId) && run.status !== 'succeeded'
    })
    const { status, number, finishedAt } = unsuccessful ?? last

    return { status, runNumber: number, finishedAt: goesOn(unsuccessful ?? last) ? null : finishedAt }
}

/**
 * The deployments of one release, in every environment of the configuration that judges. `runs` may hold
 * those of other releases, which are passed over, as are those of an action the configuration says deploys
 * nothing. Of an action it no longer has, removed or renamed, nothing tells whether it deployed anything: a
 * success of this build is passed over too, while its other runs count as any does, since doubt holds back.
 */
export function deploymentsOf(
    config: ProjectConfig,
    release: { id: string; revision: number; releaseTypeId: string },
    runs: readonly DeploymentRun[]
): Deployments {
    /** Those that can be run for this release in an environment. */
    const runnable = (environmentId: string) =>
        new Set(
            config.actions.flatMap((action) =>
                coversActionTarget(action, release.releaseTypeId, environmentId) ? [action.id] : []
            )
        )
    const quiet = new Set(config.actions.flatMap(({ id, deploys }) => (deploys === false ? [id] : [])))
    const known = new Set(config.actions.map(({ id }) => id))
    /** A success of this build that may have deployed nothing: it grants nothing and hides nothing. */
    const unknown = (run: DeploymentRun) =>
        !known.has(run.actionId) && run.status === 'succeeded' && run.releaseRevision === release.revision
    const places = new Map<string, DeploymentRun[]>()

    for (const run of runs) {
        if (run.releaseId !== release.id || quiet.has(run.actionId) || unknown(run)) continue
        const there = places.get(run.environmentId)
        if (there) there.push(run)
        else places.set(run.environmentId, [run])
    }

    return Object.fromEntries(
        config.environments.map(({ id }) => [
            id,
            deploymentOf(places.get(id) ?? [], release.revision, runnable(id))
        ])
    )
}

/** `release.succeededEnvironments`: in the order of the configuration. */
export const succeededEnvironments = (deployments: Deployments) =>
    Object.entries(deployments).flatMap(([id, { status }]) => (status === 'succeeded' ? [id] : []))

/**
 * The counting runs as one short text, equal for two reads exactly where the same runs count and stand as they
 * did: what was judged from them holds that long. A run's version would change at every look at its provider.
 */
export const deploymentStamp = (runs: readonly DeploymentRun[]) =>
    runs
        .map(({ number, status }) => `${number}:${status}`)
        .sort()
        .join(' ')

const NAMES = /\b(?:deployments|succeededEnvironments)\b/

/**
 * Whether a condition that judges a run of `action` reads where its release is deployed, so that what was read
 * of that has to stand until the write. A name anywhere in a condition counts, in text too.
 */
export function readsDeployments(config: ProjectConfig, action: Action) {
    const conditions = [
        ...config.rules.map(({ when }) => when),
        action.availability.visibleWhen,
        ...action.inputs.flatMap(({ visibleWhen, default: from }) => [
            visibleWhen,
            typeof from === 'object' && from !== null && 'expr' in from ? from.expr : null
        ])
    ]

    return conditions.some((source) => source !== null && NAMES.test(source))
}
