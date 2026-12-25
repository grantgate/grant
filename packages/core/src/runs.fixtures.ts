// SPDX-License-Identifier: Apache-2.0
// In-memory RunRepository and RunTokens for core's unit tests. The database contract tests check that the
// real repositories behave the same way.

import type { RunStatus } from '@grantgate/config-model'
import type {
    Clock,
    DispatchEvidence,
    NewRunEvent,
    RunRepository,
    RunTokens,
    RunTransition,
    StoreClock
} from './ports.ts'
import {
    CALLBACK_MISMATCH,
    type CallbackEventEvidence,
    type CallbackResultEvidence,
    type CallbackStartEvidence,
    EVENTS_GRACE_MS,
    type GuardedCallbackResults,
    type GuardedRunDetail
} from './run-callback.ts'

export interface MemoryRuns extends RunRepository, Omit<GuardedCallbackResults, 'getRunDetail'> {
    getRunDetail(id: string): Promise<GuardedRunDetail | undefined>
    runs: Map<string, GuardedRunDetail>
    events: Array<NewRunEvent & { runId: string; at: Date }>
    add(run: Partial<GuardedRunDetail> & { id: string; status: RunStatus }): GuardedRunDetail
    /** Changes a status behind the service's back, as another writer would. */
    setStatus(id: string, status: RunStatus): void
    /** Called before each transition is applied, to simulate a concurrent writer. */
    beforeTransition?: (transition: RunTransition) => void
    /** Stands for the store's own check of a claim's evidence; it holds when this is not set. */
    evidenceHolds?: (evidence: DispatchEvidence) => boolean
    /** Called before each guarded result is written, to simulate a concurrent writer. */
    beforeCommit?: (input: CallbackResultEvidence) => void
    /** The same for a guarded start. */
    beforeStart?: (input: CallbackStartEvidence) => void
}

export function memoryRuns(clock: Clock): MemoryRuns {
    const runs = new Map<string, GuardedRunDetail>()
    const events: MemoryRuns['events'] = []
    /** The run a guarded write may change: the same credential, still in scope and before its deadline. */
    const current = (input: CallbackEventEvidence) => {
        const run = runs.get(input.runId)
        const deadline = run?.guardedCallbackDeadline

        return run &&
            deadline &&
            run.orgId === input.orgId &&
            run.projectId === input.projectId &&
            run.releaseId === input.releaseId &&
            run.callbackTokenHash === input.hash &&
            deadline.getTime() === input.expiresAt.getTime() &&
            clock.now().getTime() < deadline.getTime()
            ? run
            : undefined
    }

    /** The actor and payload of what a guarded writer writes, as the stores make them. */
    const written = (by: CallbackEventEvidence['by'], payload: Record<string, unknown>) => {
        const { takenSince: _since, ...said } = by ?? {}

        return { actor: by ? `system:${by.source}` : 'run_token', payload: { ...payload, ...said } }
    }

    const repo: MemoryRuns = {
        runs,
        events,
        add(partial) {
            const run: GuardedRunDetail = {
                orgId: 'org',
                projectId: 'project',
                releaseId: 'release',
                guardedCallbackDeadline: partial.callbackTokenExpiresAt ?? null,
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
            const { timeWindow, evidence } = transition
            const at = clock.now().getTime()

            if (
                !run ||
                !transition.from.includes(run.status) ||
                (transition.expectedVersion !== undefined && run.version !== transition.expectedVersion) ||
                (timeWindow && !(at >= timeWindow.from && at < timeWindow.until)) ||
                (evidence && repo.evidenceHolds?.(evidence) === false)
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
        async commitCallbackResult(input) {
            repo.beforeCommit?.(input)
            const run = current(input)
            const now = clock.now()

            if (!run || run.version !== input.version || run.status !== input.from) {
                return false
            }

            const { note, links } = input
            const result = {
                conclusion: input.to,
                ...(note !== undefined && { note }),
                ...(links !== undefined && { links })
            }

            Object.assign(run, {
                status: input.to,
                version: run.version + 1,
                result,
                dispatchUncertain: false,
                nextReconcileAt: null,
                startedAt: run.startedAt ?? now,
                finishedAt: now,
                updatedAt: now
            })
            events.push({
                runId: run.id,
                type: input.from === 'queued' || input.from === 'running' ? 'status_changed' : 'late_update',
                fromStatus: input.from,
                toStatus: input.to,
                ...written(input.by, {
                    source: 'callback',
                    ...(note !== undefined && { note }),
                    ...(links !== undefined && { links })
                }),
                at: now
            })
            return true
        },
        async commitCallbackStart(input) {
            repo.beforeStart?.(input)
            const run = current(input)
            const now = clock.now()
            if (!run || run.version !== input.version || run.status !== 'queued' || !run.dispatchUncertain) {
                return false
            }

            const { correlationError, lateLookups, ...state } = run.executorState ?? {}
            Object.assign(run, {
                status: 'running',
                version: run.version + 1,
                dispatchUncertain: false,
                executorState: { ...state, ...(input.links?.length && { reportedLinks: input.links }) },
                startedAt: input.startedAt,
                nextReconcileAt: run.timeoutAt,
                updatedAt: now
            })
            events.push({
                runId: run.id,
                type: 'status_changed',
                fromStatus: 'queued',
                toStatus: 'running',
                actor: input.by ? `system:${input.by.source}` : 'run_token',
                payload: { source: input.by?.source ?? 'callback' },
                at: now
            })
            return true
        },
        async appendCallbackEvent(input) {
            const run = current(input)
            if (!run) return 'refused'

            const finishedAt = (run.finishedAt ?? run.updatedAt).getTime()
            const active = run.status === 'queued' || run.status === 'running'
            const { note, links, afterCancel, reported } = input
            const status = afterCancel?.status ?? reported
            if (afterCancel && run.status !== 'cancelled') return 'refused'
            if (!afterCancel && !active && clock.now().getTime() > finishedAt + EVENTS_GRACE_MS) return 'late'

            const payload = {
                ...(status && { status }),
                ...(note !== undefined && { note }),
                ...(links !== undefined && { links })
            }
            events.push({
                runId: run.id,
                type: afterCancel?.status ? 'late_update' : 'callback_event',
                ...written(input.by, payload),
                at: clock.now()
            })
            return 'added'
        },
        async recordCallbackMismatch({ runId, orgId, reported }) {
            const run = runs.get(runId)
            const ended = run && ['succeeded', 'failed', 'cancelled'].includes(run.status)
            const told = events.some((e) => e.runId === runId && e.payload?.code === CALLBACK_MISMATCH)
            if (!ended || run.orgId !== orgId || run.status === reported || told) return false
            if (run.result?.providerStatus === undefined) return false

            events.push({
                runId,
                type: 'error',
                actor: 'system',
                payload: { during: 'callback', code: CALLBACK_MISMATCH, reported, provider: run.status },
                at: clock.now()
            })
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

/** `clock` read as a database's, asynchronously. Read number `failAt`, counting from 1, fails. */
export function storeClock(clock: Clock, failAt?: number): StoreClock & { reads: number } {
    const store = {
        reads: 0,
        async now() {
            if (++store.reads === failAt) throw new Error('database clock unavailable')
            return clock.now()
        }
    }

    return store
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
