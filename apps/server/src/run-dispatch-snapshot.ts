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
 * A revision a run of the project was admitted with, its stored hash checked. Undefined when it cannot be
 * trusted.
 */
export async function readAdmittedRevision(
    store: Pick<ConfigStore, 'getRevision'>,
    scope: OrgScope,
    { configRevisionId, projectId }: Pick<RunAdmissionSnapshot, 'configRevisionId' | 'projectId'>
): Promise<{ document: unknown; config: ProjectConfig } | undefined> {
    const revision = await store.getRevision(configRevisionId, {
        orgId: scope.orgId,
        projectId,
        exactId: true
    })
    if (
        !revision ||
        revision.id !== configRevisionId ||
        revision.projectId !== projectId ||
        !revision.documentHash ||
        (revision.status !== 'published' && revision.status !== 'superseded')
    ) {
        return undefined
    }

    const { config } = parseConfig(revision.document)
    if (!config) return undefined

    return matchesRevisionHash(revision) ? { document: revision.document, config } : undefined
}

/** The action and environment a run was admitted for, of that revision; undefined when it has them not. */
export function admittedTarget(
    config: ProjectConfig,
    { actionId, environmentId }: Pick<RunAdmissionSnapshot, 'actionId' | 'environmentId'>
): { action: Action; environment: Environment | null } | undefined {
    const action = config.actions.find(({ id }) => id === actionId)
    if (!action) return undefined

    const environment = config.environments.find(({ id }) => id === environmentId) ?? null
    if (!environment && environmentId !== null) return undefined

    return { action, environment }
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

    const revision = await readAdmittedRevision(store, scope, admission)
    if (!revision) return undefined

    const target = admittedTarget(revision.config, admission)
    if (!target) return undefined
    const { action } = target

    // Older runs could retain null placeholders for secret inputs. Never pass those keys to a worker.
    const inputs = { ...admission.inputs }
    for (const input of action.inputs) {
        if (input.type === 'secret') delete inputs[input.key]
    }
    return { admission: { ...admission, inputs }, ...revision, ...target }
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
