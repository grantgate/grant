// SPDX-License-Identifier: Apache-2.0
// Lock key of a run (.plan/10 §15). Runs with the same key exclude each other while active (D-10.4).

import type { LockScope } from '@grantgate/config-model'

export interface LockSettings {
    scope: LockScope
    /** Actions sharing a group share one lock, such as an OTA update and a native build. */
    group?: string
}

export interface LockTarget {
    projectId: string
    actionId: string
    releaseId: string
    environmentId?: string | null
}

/** null means the run takes no lock at all. */
export function lockKey({ scope, group }: LockSettings, target: LockTarget): string | null {
    if (scope === 'none') {
        return null
    }

    if (scope === 'environment') {
        if (!target.environmentId) {
            throw new Error('Lock scope "environment" needs an environment (CFG-211)')
        }

        // Environment locks ignore the group: one active run per environment, whatever the action (D-10.17).
        return `${target.projectId}:e:${target.environmentId}`
    }

    const owner = group ?? `action:${target.actionId}`
    const base = `${target.projectId}:${owner}:r:${target.releaseId}`

    return scope === 'release' ? base : `${base}:e:${target.environmentId ?? '-'}`
}
