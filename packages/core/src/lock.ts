// SPDX-License-Identifier: Apache-2.0
// Locks of a run (.plan/10 §15). Two keys work together:
//
// - lockKey: runs with the same key exclude each other while active (unique partial index, D-10.4).
// - envKey + envExclusive: a reader/writer lock on one environment. Every locked run in an environment
//   takes it shared; scope `environment` takes it exclusive, so a production migration and an OTA
//   update on production never run at the same time, whatever their actions or groups.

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

export interface RunLocks {
    /** null: the run takes no lock of its own (scope `none`). */
    lockKey: string | null
    /** null: the run does not touch an environment lock. */
    envKey: string | null
    envExclusive: boolean
}

// Every part is percent-encoded, so ":", "|" and "=" inside ids or group names can never make two
// different locks produce the same key.
const part = (name: string, value: string) => `${name}=${encodeURIComponent(value)}`

export function runLocks({ scope, group }: LockSettings, target: LockTarget): RunLocks {
    const environmentId = target.environmentId ?? null
    const project = part('p', target.projectId)
    const envKey = environmentId === null ? null : `${project}|${part('e', environmentId)}`

    if (scope === 'none') {
        return { lockKey: null, envKey: null, envExclusive: false }
    }

    if (scope === 'environment') {
        if (envKey === null) {
            throw new Error('Lock scope "environment" needs an environment (CFG-211)')
        }

        // The group is ignored: the environment itself is the lock (D-10.17).
        return { lockKey: envKey, envKey, envExclusive: true }
    }

    // A named group and the default per-action group use different prefixes, so they cannot collide.
    const owner = group === undefined ? part('a', target.actionId) : part('g', group)
    const base = `${project}|${owner}|${part('r', target.releaseId)}`
    const lockKey =
        scope === 'release' ? base : `${base}|${environmentId === null ? 'noenv' : part('e', environmentId)}`

    return { lockKey, envKey, envExclusive: false }
}
