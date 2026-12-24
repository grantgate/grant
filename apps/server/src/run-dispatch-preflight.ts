// SPDX-License-Identifier: Apache-2.0
// Judge a queued run again at the moment it is about to be sent (09 §8.4). It runs with the settings selected
// at admission; policy is judged from the published configuration and the live release, at the database's
// time. The caller sends only through dispatchRun with the returned claim, which is taken only while what was
// judged here still holds.

import { parseConfig } from '@grantgate/config-model'
import { type DispatchInput, matchesActionTarget, type OrgScope, type ReleaseRecord } from '@grantgate/core'
import {
    type ConfigStore,
    changedRunTargets,
    type GuardedCallbackResultStore,
    type ProjectRow,
    type ReleaseStore,
    type RunStore,
    type StoredRunDetail
} from '@grantgate/db'
import { logFields } from './error-text.ts'
import { matchesRevisionHash } from './revision-hash.ts'
import { type RunDispatchSnapshot, readRunDispatchSnapshot } from './run-dispatch-snapshot.ts'

export type DispatchPreflightReads = Pick<ConfigStore, 'getProject' | 'getRevision'> &
    Pick<ReleaseStore, 'getRelease'> &
    Pick<RunStore, 'getRunAdmission' | 'getDispatchState'> &
    Pick<GuardedCallbackResultStore, 'getRunDetail'>

export interface DispatchPreflightOptions {
    store: DispatchPreflightReads
    log?: { error(message: string): void }
}

export type DispatchRefusalCode =
    | 'dispatch_snapshot_unreadable'
    | 'dispatch_project_unavailable'
    | 'dispatch_config_invalid'
    | 'dispatch_action_removed'
    | 'dispatch_environment_removed'
    | 'dispatch_action_changed'
    | 'dispatch_environment_changed'
    | 'dispatch_release_missing'
    | 'dispatch_release_changed'
    | 'dispatch_release_unavailable'

/** Why a run may never be sent. */
export interface DispatchRefusal {
    runId: string
    /** The version judged: the run is ended only while nothing has written it since. */
    expectedVersion: number
    code: DispatchRefusalCode
    message: string
}

export type DispatchPreflight =
    | {
          kind: 'send'
          run: StoredRunDetail
          /** The execution settings selected at admission: what the executor is given. */
          snapshot: RunDispatchSnapshot
          /** The live project and release that were judged. */
          project: ProjectRow
          release: ReleaseRecord
          /** Give these to dispatchRun unchanged. */
          claim: Required<Pick<DispatchInput, 'expectedVersion' | 'evidence'>>
      }
    | ({ kind: 'refused' } & DispatchRefusal)
    /** Nothing to do: the run is not there, has left `queued`, or is the reconciler's. */
    | { kind: 'gone'; status: string }
    /** No verdict: a read failed, or what was read changed meanwhile. Leave the run alone and try again. */
    | { kind: 'retry'; reason: 'unavailable' | 'changed' }

async function judge(
    store: DispatchPreflightReads,
    scope: OrgScope,
    runId: string
): Promise<DispatchPreflight> {
    const run = await store.getRunDetail(runId)
    if (run?.orgId !== scope.orgId) return { kind: 'gone', status: 'missing' }
    if (run.status !== 'queued') return { kind: 'gone', status: run.status }
    if (run.dispatchUncertain) return { kind: 'gone', status: 'uncertain' }
    const refuse = (code: DispatchRefusalCode, message: string): DispatchPreflight => ({
        kind: 'refused',
        runId: run.id,
        expectedVersion: run.version,
        code,
        message
    })
    const projectGone = () =>
        refuse(
            'dispatch_project_unavailable',
            `The project of this run is archived or no longer in this organization, so this run was not sent. If the project should be in use, restore it and start a new run.`
        )

    const project = await store.getProject(run.projectId)
    if (project?.orgId !== scope.orgId) return projectGone()
    const snapshot = await readRunDispatchSnapshot(store, scope, run.id)
    if (!snapshot)
        return refuse(
            'dispatch_snapshot_unreadable',
            'The settings this run was started with could not be read, so it was not sent. Start a new run. If that fails the same way, ask a Grant administrator to check the stored configuration revisions.'
        )
    const { admission } = snapshot
    const state = await store.getDispatchState(scope, {
        runId: run.id,
        projectId: project.id,
        releaseId: admission.releaseId,
        releaseRevision: admission.releaseRevision,
        actionId: admission.actionId,
        environmentId: admission.environmentId,
        rerun: snapshot.action.rerun
    })
    // The run or its project was written since it was read: the next look says how it stands.
    if (!state) return { kind: 'retry', reason: 'changed' }
    if (state.archived) return projectGone()

    const policyId = project.publishedRevisionId
    /** Each says whether something read here that a refusal may rest on is still current. */
    const stillCurrent = [async () => (await store.getProject(project.id))?.publishedRevisionId === policyId]
    // A refusal is final, so it must not rest on what has been replaced meanwhile.
    const refuseUnlessMoved = async (
        code: DispatchRefusalCode,
        message: string
    ): Promise<DispatchPreflight> => {
        for (const current of stillCurrent)
            if (!(await current())) return { kind: 'retry', reason: 'changed' }
        return refuse(code, message)
    }
    const published = policyId
        ? await store.getRevision(policyId, { orgId: scope.orgId, projectId: project.id, exactId: true })
        : undefined
    const policy =
        published?.status === 'published' && matchesRevisionHash(published)
            ? parseConfig(published.document).config
            : undefined
    // A publish since the project was read moved the pointer; one that stayed put names a broken revision.
    if (!policyId || !published || !policy)
        return refuseUnlessMoved(
            'dispatch_config_invalid',
            `The published configuration could not be verified, so this run was not sent. Ask a project builder to publish the configuration again, then start a new run.`
        )

    const action = policy.actions.find(({ id }) => id === admission.actionId)
    if (!action)
        return refuseUnlessMoved(
            'dispatch_action_removed',
            `The action \`${admission.actionId}\` is no longer in the published configuration, so this run was not sent. Start a new run with an action the project still has.`
        )
    const environment = policy.environments.find(({ id }) => id === admission.environmentId) ?? null
    if (admission.environmentId !== null && !environment)
        return refuseUnlessMoved(
            'dispatch_environment_removed',
            `The environment \`${admission.environmentId}\` is no longer in the published configuration, so this run was not sent. Start a new run for an environment the project still has.`
        )
    // What a publish expires a waiting approval for.
    const changed =
        policyId === admission.configRevisionId
            ? undefined
            : changedRunTargets(snapshot.document, published.document)
    if (changed?.all || changed?.actions.includes(action.id))
        return refuseUnlessMoved(
            'dispatch_action_changed',
            `The settings of the action \`${action.id}\` were changed and published after this run was started, so it was not sent. Review the action, then start a new run.`
        )
    if (environment && changed?.environments.includes(environment.id))
        return refuseUnlessMoved(
            'dispatch_environment_changed',
            `The protection or approval settings of the environment \`${environment.id}\` were changed and published after this run was started, so it was not sent. Start a new run.`
        )

    const release = await store.getRelease(scope, admission.releaseId)
    stillCurrent.push(
        async () => (await store.getRelease(scope, admission.releaseId))?.rowVersion === release?.rowVersion
    )
    if (release?.projectId !== project.id)
        return refuseUnlessMoved(
            'dispatch_release_missing',
            'The release of this run is no longer in the project, so it was not sent. Start a new run for a current release.'
        )
    if (release.revision !== admission.releaseRevision)
        return refuseUnlessMoved(
            'dispatch_release_changed',
            `The release was built or announced again after this run was started (revision ${admission.releaseRevision}, now ${release.revision}), so it was not sent. Check the release, then start a new run.`
        )
    if (!matchesActionTarget(action, release.releaseTypeId, release.status, environment?.id ?? null))
        return refuseUnlessMoved(
            'dispatch_release_unavailable',
            `The release is now ${release.status}, and the action \`${action.id}\` is not available for it, so this run was not sent. Start a new run for a release the action allows.`
        )

    return {
        kind: 'send',
        run,
        snapshot,
        project,
        release,
        claim: {
            expectedVersion: run.version,
            evidence: {
                orgId: scope.orgId,
                projectId: project.id,
                releaseId: release.id,
                releaseRevision: release.revision,
                releaseRowVersion: release.rowVersion,
                actionId: action.id,
                environmentId: admission.environmentId,
                publishedRevisionId: policyId,
                rerun: action.rerun,
                connection: null
            }
        }
    }
}

/**
 * Read live state and say whether the run may be sent now. Writes nothing. A read that fails is no verdict
 * on the run.
 */
export async function preflightRunDispatch(
    { store, log }: DispatchPreflightOptions,
    scope: OrgScope,
    runId: string
): Promise<DispatchPreflight> {
    try {
        return await judge(store, scope, runId)
    } catch (error) {
        log?.error(`dispatch preflight of run ${runId} failed: ${JSON.stringify(logFields(error))}`)
        return { kind: 'retry', reason: 'unavailable' }
    }
}
