// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto'
import {
    type Action,
    canonicalJson,
    type Environment,
    type ProjectConfig,
    parseConfig
} from '@grantgate/config-model'
import type { OrgScope } from '@grantgate/core'
import type { ConfigStore, RunAdmissionSnapshot, RunStore } from '@grantgate/db'

type SnapshotStore = Pick<RunStore, 'getRunAdmission'> & Pick<ConfigStore, 'getRevision'>

export interface RunDispatchSnapshot {
    admission: RunAdmissionSnapshot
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

    // Hash the stored document, not the normalized or migrated result of parsing it.
    let canonical: string
    try {
        canonical = canonicalJson(revision.document)
    } catch (error) {
        if (error instanceof TypeError) return undefined
        throw error
    }
    if (createHash('sha256').update(canonical).digest('hex') !== revision.documentHash) return undefined

    const action = config.actions.find(({ id }) => id === admission.actionId)
    if (!action) return undefined

    const environment = config.environments.find(({ id }) => id === admission.environmentId) ?? null
    if (!environment && admission.environmentId !== null) return undefined

    // Older runs could retain null placeholders for secret inputs. Never pass those keys to a worker.
    const inputs = { ...admission.inputs }
    for (const input of action.inputs) {
        if (input.type === 'secret') delete inputs[input.key]
    }
    return { admission: { ...admission, inputs }, config, action, environment }
}
