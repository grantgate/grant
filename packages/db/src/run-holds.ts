// SPDX-License-Identifier: Apache-2.0
// What findReleaseHolds answers from the two reads each dialect makes for it: createRun's lock and rerun
// conditions (conflictingRunLock, rerunBlocker), applied to rows already read, so that many targets cost no
// more reads than one. The contract tests hold it to findRunHolds, which asks the database with them.

import { LOCK_HOLDING_STATUSES, type RunStatus } from '@grantgate/config-model'
import type { HeldBy, HoldTarget, RunHolds } from './store.ts'

/** A run of the project that holds a lock. SQLite answers a boolean as 0 or 1. */
export interface HoldingRunRow extends HeldBy {
    lockKey: string | null
    envKey: string | null
    envExclusive: boolean | number
}

/** A run of the release revision. `counted`: it says something of its target (run-decision.ts). */
export interface TargetRunRow extends HeldBy {
    actionId: string
    environmentId: string | null
    counted: boolean | number
}

const holding = new Set<RunStatus>(LOCK_HOLDING_STATUSES)
const held = ({ id, number, status }: HeldBy): HeldBy => ({ id, number, status })

/** The same lock, or the same environment where either of the two takes the whole of it. */
const takes = ({ lockKey, envKey, envExclusive }: HoldTarget, run: HoldingRunRow) =>
    (lockKey !== null && run.lockKey === lockKey) ||
    (envKey !== null && run.envKey === envKey && (envExclusive || Boolean(run.envExclusive)))

/** The newest run of the target that the rerun policy looks at, where it still refuses another. */
function blockerOf({ actionId, environmentId, rerun }: HoldTarget, runs: readonly TargetRunRow[]) {
    if (rerun === 'always') return undefined
    let latest: TargetRunRow | undefined

    for (const run of runs) {
        if (run.actionId !== actionId || run.environmentId !== environmentId) continue
        if (rerun === 'never_after_success' ? run.status !== 'succeeded' : !run.counted) continue
        if (!latest || run.number > latest.number) latest = run
    }

    return latest && (latest.status === 'succeeded' || holding.has(latest.status)) ? latest : undefined
}

/** `holders` in the order of their numbers: the first that is in the way of a target is named. */
export function holdsOf(
    targets: readonly HoldTarget[],
    holders: readonly HoldingRunRow[],
    runs: readonly TargetRunRow[]
): RunHolds[] {
    return targets.map((target) => {
        const lock = holders.find((run) => takes(target, run))
        const blocker = blockerOf(target, runs)

        return { lock: lock ? held(lock) : null, rerun: blocker ? held(blocker) : null }
    })
}
