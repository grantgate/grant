// SPDX-License-Identifier: Apache-2.0
// The writes that record what a send led to: that the provider accepted it, that nothing was started, or what
// an answer that rules neither out said. Lost, any leaves the run marked as possibly sent: it is not sent
// again, and keeps its lock until a search or its report says what became of it, or its time limit passes,
// and the last leaves no word of why. So they are tried again, for as long as the job's claim gives.

import type { RunRepository } from '@grantgate/core'
import { logFields } from './error-text.ts'

/** The wait after the first try; each next one is twice as long, up to the longest. */
const FIRST_WAIT_MS = 200
const LONGEST_WAIT_MS = 5_000
/** Tries made however little time is left: with their waits they take under a second. */
const TRIES_ANYWAY = 3

export interface RecordingOptions {
    log: { error(fields: object, message: string): void }
    /** How long is left to try in; nothing once the job sees that Grant is stopping. */
    left: () => number
    /** The wait between tries. */
    pause: (ms: number) => Promise<void>
}

/**
 * The runs as dispatchRun is given them, for one delivery. A write that records an accepted run holds only to
 * the status it moves from: where a try was written and only its answer lost, the next does nothing.
 * (Recording where a run ran after its result, or an acceptance that named no run, keeps its status: written
 * twice, it says the same thing twice.)
 * A run whose claim was released is still `queued`, as is one left in doubt, so a later try of what records
 * either holds to the version the claim left: it writes over neither a try that landed nor anything written
 * since.
 */
export function recording(runs: RunRepository, { log, left, pause }: RecordingOptions): RunRepository {
    let claimed: number | undefined
    /** Whether the claim's write threw: the read that tells whether it landed is then tried like a write. */
    let unanswered = false

    /** Tries again, with longer waits, for as long as there is time. */
    async function persist<T>(act: (again: boolean) => Promise<T>, gaveUp: (error: unknown) => void) {
        for (let tried = 1; ; tried++) {
            try {
                return await act(tried > 1)
            } catch (error) {
                const next = Math.min(FIRST_WAIT_MS * 2 ** (tried - 1), LONGEST_WAIT_MS)
                if (tried >= TRIES_ANYWAY && left() <= next) {
                    gaveUp(error)
                    throw error
                }
                await pause(next)
            }
        }
    }

    return {
        getRunDetail: (id) =>
            unanswered
                ? persist(
                      () => runs.getRunDetail(id),
                      (error) =>
                          log.error(
                              { runId: id, ...logFields(error) },
                              'nothing was sent, but whether the run is marked as possibly sent could not be read: check the database'
                          )
                  )
                : runs.getRunDetail(id),
        appendRunEvent: (id, event, now) => runs.appendRunEvent(id, event, now),
        async transition(change) {
            // The last is an acceptance that named no run: lost, a search that finds none would end the run
            // and free its lock, though it was started.
            const accepted =
                change.to === 'running' ||
                change.to === 'succeeded' ||
                !!change.patch?.externalRef ||
                change.patch?.executorState?.dispatchAccepted === true
            const unstarted = !accepted && change.patch?.dispatchUncertain === false
            const claim = !!change.patch?.callbackTokenHash
            const doubted = !accepted && !claim && change.patch?.executorState?.unexpectedStatus !== undefined

            if (!accepted && !unstarted && !doubted) {
                try {
                    const won = await runs.transition(change)
                    if (won && claim && change.expectedVersion !== undefined)
                        claimed = change.expectedVersion + 1
                    return won
                } catch (error) {
                    if (claim) {
                        unanswered = true
                        // Logged here: once the claim is given back, nothing else carries the failure.
                        log.error(
                            { runId: change.id, ...logFields(error) },
                            'the write that claims a run before it is sent failed: nothing was sent, check the database'
                        )
                    }
                    throw error
                }
            }

            return persist(
                (again) =>
                    runs.transition(
                        (unstarted || doubted) && again
                            ? { ...change, expectedVersion: change.expectedVersion ?? claimed }
                            : change
                    ),
                (error) =>
                    log.error(
                        { runId: change.id, externalRef: change.patch?.externalRef, ...logFields(error) },
                        accepted
                            ? 'an accepted run could not be recorded: look for it at the provider before it is run again'
                            : unstarted
                              ? 'a run that was not started could not be recorded as such, so it stays marked as possibly sent: check the database'
                              : 'what a run’s send was answered with could not be recorded: it stays marked as possibly sent, so look for it at the provider, and check the database'
                    )
            )
        }
    }
}
