// SPDX-License-Identifier: Apache-2.0

import { PROJECT_ROLES, type ProjectRole } from '@grantgate/config-model'
import type { OrgScope } from '@grantgate/core'
import { isUuid } from './config-store.ts'
import { approvalSessionParameters, type RunWriteSession } from './run-approval-session.ts'
import type { ProjectAccessSnapshot } from './store.ts'

/** Internal evidence from an authenticated replay. The caller must authorize the observed roles. */
export interface EvaluatedReplayExpiry {
    runId: string
    runVersion: number
    projectId: string
    releaseId: string
    requestKey: string
    requestHash: string
    access: ProjectAccessSnapshot
    session: RunWriteSession
    /** Verified by the caller: null means the observed organization role is sufficient. */
    qualifyingRoles?: readonly ProjectRole[] | null
}

/**
 * A copy of the access the caller evaluated for `userId`, or undefined when a write could not compare it with
 * the stored rows. `offered` are the roles one of which must still be held: null when membership is enough.
 */
export function projectAccessEvidence(
    userId: string,
    access: ProjectAccessSnapshot,
    offered: readonly ProjectRole[] | null | undefined
) {
    const roles = Array.isArray(access?.roles) ? [...access.roles] : undefined
    const qualifyingRoles = Array.isArray(offered) ? [...offered] : offered
    if (
        !roles ||
        userId !== access.userId ||
        typeof access.orgRole !== 'string' ||
        (access.verifiedEmail !== null && typeof access.verifiedEmail !== 'string') ||
        !roles.every((role) => PROJECT_ROLES.includes(role)) ||
        (qualifyingRoles !== undefined &&
            qualifyingRoles !== null &&
            (!Array.isArray(qualifyingRoles) ||
                !qualifyingRoles.length ||
                !qualifyingRoles.every((role) => roles.includes(role))))
    )
        return undefined
    return { access: { ...access, roles }, qualifyingRoles }
}

export function prepareReplayExpiry(scope: OrgScope, input: EvaluatedReplayExpiry) {
    const {
        runId,
        runVersion,
        projectId,
        releaseId,
        requestKey,
        requestHash,
        access,
        session,
        qualifyingRoles
    } = input
    const observed = session && approvalSessionParameters(scope, session)
    const held = observed && projectAccessEvidence(observed.userId, access, qualifyingRoles)
    if (
        !observed ||
        !held ||
        !Number.isInteger(runVersion) ||
        runVersion < 1 ||
        runVersion >= 2_147_483_647 ||
        ![runId, projectId, releaseId].every((id) => typeof id === 'string' && isUuid(id)) ||
        typeof requestKey !== 'string' ||
        !requestKey.startsWith(`user:${observed.userId}:`) ||
        !isUuid(requestKey.slice(`user:${observed.userId}:`.length)) ||
        typeof requestHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(requestHash)
    )
        return undefined
    return {
        orgId: observed.orgId,
        runId,
        runVersion,
        projectId,
        releaseId,
        requestKey,
        requestHash,
        actorId: `user:${observed.userId}`,
        ...held,
        session: observed
    }
}

/** Keep explicit cutoffs inside the shared canonical timestamp range. */
export function replayExpiryCutoff(cutoff: Date | null) {
    if (cutoff === null) return null
    try {
        const date = new Date(Date.prototype.getTime.call(cutoff))
        const year = date.getUTCFullYear()
        return year >= 1 && year <= 9999 ? date : undefined
    } catch {
        return undefined
    }
}
