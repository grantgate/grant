// SPDX-License-Identifier: Apache-2.0
// In-memory RunRepository and RunTokens for core's unit tests. The database contract tests check that the
// real repositories behave the same way.

import type { RunStatus } from '@grantgate/config-model'
import type { Clock, NewRunEvent, RunDetail, RunRepository, RunTokens, RunTransition } from './ports.ts'

export interface MemoryRuns extends RunRepository {
    runs: Map<string, RunDetail>
    events: Array<NewRunEvent & { runId: string; at: Date }>
    add(run: Partial<RunDetail> & { id: string; status: RunStatus }): RunDetail
    /** Changes a status behind the service's back, as another writer would. */
    setStatus(id: string, status: RunStatus): void
    /** Called before each transition is applied, to simulate a concurrent writer. */
    beforeTransition?: (transition: RunTransition) => void
}

export function memoryRuns(clock: Clock): MemoryRuns {
    const runs = new Map<string, RunDetail>()
    const events: MemoryRuns['events'] = []

    const repo: MemoryRuns = {
        runs,
        events,
        add(partial) {
            const run: RunDetail = {
                orgId: 'org',
                number: runs.size + 1,
                actorId: 'alice',
                version: 1,
                externalRef: null,
                executorState: null,
                dispatchUncertain: false,
                callbackTokenHash: null,
                callbackTokenExpiresAt: null,
                result: null,
                startedAt: null,
                finishedAt: null,
                timeoutAt: null,
                nextReconcileAt: null,
                updatedAt: clock.now(),
                ...partial
            }

            runs.set(run.id, run)
            return run
        },
        setStatus(id, status) {
            const run = runs.get(id)

            if (!run) {
                throw new Error(`no run ${id}`)
            }

            run.status = status
        },
        async getRunDetail(id) {
            const run = runs.get(id)

            return run && { ...run }
        },
        async transition(transition) {
            repo.beforeTransition?.(transition)
            const run = runs.get(transition.id)

            if (
                !run ||
                !transition.from.includes(run.status) ||
                (transition.expectedVersion !== undefined && run.version !== transition.expectedVersion)
            ) {
                return false
            }

            const patch = Object.fromEntries(
                Object.entries(transition.patch ?? {}).filter(([, value]) => value !== undefined)
            )

            Object.assign(run, patch, {
                status: transition.to,
                version: run.version + 1,
                updatedAt: transition.now
            })

            for (const event of transition.events ?? []) {
                events.push({ ...event, runId: run.id, at: transition.now })
            }

            return true
        },
        async appendRunEvent(runId, event, now) {
            if (!runs.has(runId)) {
                return false
            }

            events.push({ ...event, runId, at: now })
            return true
        }
    }

    return repo
}

/** Deterministic tokens: `tok-<n>`, hashed as `hash(<token>)`. */
export function fakeTokens(): RunTokens & { issued: string[] } {
    const issued: string[] = []
    const hashOf = (token: string) => `hash(${token})`

    return {
        issued,
        async issue() {
            const token = `tok-${issued.length + 1}`

            issued.push(token)
            return { token, hash: hashOf(token) }
        },
        verify: async (token, hash) => hashOf(token) === hash
    }
}

export function fixedClock(start = '2026-12-07T08:00:00Z'): Clock & { advance(ms: number): void } {
    let now = Date.parse(start)

    return {
        now: () => new Date(now),
        advance: (ms) => {
            now += ms
        }
    }
}
