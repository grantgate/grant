// SPDX-License-Identifier: Apache-2.0

import {
    type Action,
    type Environment,
    type ProjectConfig,
    parseConfig,
    type ResultMode,
    resultModeOf
} from '@grantgate/config-model'
import type { OrgScope } from '@grantgate/core'
import type { ConfigStore, GuardedCallbackResultStore, RunAdmissionSnapshot, RunStore } from '@grantgate/db'
import { matchesRevisionHash } from './revision-hash.ts'

type SnapshotStore = Pick<RunStore, 'getRunAdmission'> & Pick<ConfigStore, 'getRevision'>

export interface RunDispatchSnapshot {
    admission: RunAdmissionSnapshot
    /** The admitted revision's document as stored, to compare with a later publish. */
    document: unknown
    config: ProjectConfig
    action: Action
    environment: Environment | null
}

/**
 * Resolves the execution settings selected at admission, even after a later publish. This is not a guard:
 * the worker must still check live state and policy before taking a dispatch claim or calling a provider.
 */
export async function readRunDispatchSnapshot(
    store: SnapshotStore,
    scope: OrgScope,
    runId: string
): Promise<RunDispatchSnapshot | undefined> {
    const admission = await store.getRunAdmission(scope, runId)
    if (!admission) return undefined

    const revision = await store.getRevision(admission.configRevisionId, {
        orgId: scope.orgId,
        projectId: admission.projectId,
        exactId: true
    })
    if (
        !revision ||
        revision.id !== admission.configRevisionId ||
        revision.projectId !== admission.projectId ||
        !revision.documentHash ||
        (revision.status !== 'published' && revision.status !== 'superseded')
    ) {
        return undefined
    }

    const { config } = parseConfig(revision.document)
    if (!config) return undefined

    if (!matchesRevisionHash(revision)) return undefined

    const action = config.actions.find(({ id }) => id === admission.actionId)
    if (!action) return undefined

    const environment = config.environments.find(({ id }) => id === admission.environmentId) ?? null
    if (!environment && admission.environmentId !== null) return undefined

    // Older runs could retain null placeholders for secret inputs. Never pass those keys to a worker.
    const inputs = { ...admission.inputs }
    for (const input of action.inputs) {
        if (input.type === 'secret') delete inputs[input.key]
    }
    return { admission: { ...admission, inputs }, document: revision.document, config, action, environment }
}

/**
 * How the run's result is learnt, by the revision it was admitted with, for the run callbacks. Undefined only
 * for a run with no revision, which was never admitted. Throws for any other run whose admission or revision
 * cannot be read: a result must not end a run a person is to finish.
 */
export async function readResultMode(
    store: SnapshotStore & Pick<GuardedCallbackResultStore, 'getRunDetail'>,
    scope: OrgScope,
    runId: string
): Promise<ResultMode | undefined> {
    const run = await store.getRunDetail(runId)
    if (run?.orgId === scope.orgId && run.configRevisionId === null) return undefined
    const snapshot = await readRunDispatchSnapshot(store, scope, runId)
    if (!snapshot) throw new Error('The admission of the run, or its revision, could not be verified')
    return resultModeOf(snapshot.action)
}
