// SPDX-License-Identifier: Apache-2.0

import { approvalSessionParameters, type SessionParameters } from './run-approval-session.ts'
import { refuseUnusableId } from './run-decision.ts'
import type { NewJob, NewRun } from './store.ts'

/** Capture write identity and access evidence synchronously before the guarded write can wait. */
export function captureSessionAdmission(input: NewRun): NewRun {
    const admission = input.admission
    if (!admission || admission.session === undefined) return input
    return {
        ...input,
        now: new Date(input.now),
        admission: {
            ...admission,
            expiresAt: admission.expiresAt === null ? null : new Date(admission.expiresAt),
            queuedAt: admission.queuedAt === null ? null : new Date(admission.queuedAt),
            dispatchAt: admission.dispatchAt === null ? null : new Date(admission.dispatchAt),
            projectAccess: { ...admission.projectAccess, roles: [...admission.projectAccess.roles] },
            inputs: Object.fromEntries(
                Object.entries(admission.inputs).map(([key, value]) => [
                    key,
                    Array.isArray(value) ? [...value] : value
                ])
            ),
            timeWindow: admission.timeWindow && { ...admission.timeWindow }
        }
    }
}

/**
 * Undefined is legacy admission without evidence; null is a supplied but inadmissible session. Throws
 * RunIdUnusableError for an account that no new session would help.
 */
export function admissionSessionParameters(input: NewRun): SessionParameters | null | undefined {
    const admission = input.admission
    const observed = admission?.session
    if (observed === undefined) return undefined
    if (!observed || input.source !== 'web') return null
    // Of the id as observed: one that is no UUID makes no parameters, and would read as a changed session.
    refuseUnusableId(observed.userId)
    const session = approvalSessionParameters(input, observed)
    if (
        !session ||
        admission?.projectAccess.userId !== session.userId ||
        input.actorId !== `user:${session.userId}`
    )
        return null
    return session
}

/** Capture the JSON representation that the job writers will persist, not caller-owned objects. */
export const captureSessionJobs = (jobs: readonly NewJob[]) =>
    jobs.map((job) => ({
        ...job,
        runAt: new Date(job.runAt),
        payload: JSON.parse(JSON.stringify(job.payload)) as unknown
    }))
