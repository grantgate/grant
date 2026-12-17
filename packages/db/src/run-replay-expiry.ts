// SPDX-License-Identifier: Apache-2.0

import { PROJECT_ROLES } from '@grantgate/config-model'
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
}

export function prepareReplayExpiry(scope: OrgScope, input: EvaluatedReplayExpiry) {
    const { runId, runVersion, projectId, releaseId, requestKey, requestHash, access, session } = input
    const observed = session && approvalSessionParameters(scope, session)
    const roles = Array.isArray(access?.roles) ? [...access.roles] : undefined
    if (
        !observed ||
        !access ||
        !Number.isInteger(runVersion) ||
        runVersion < 1 ||
        runVersion >= 2_147_483_647 ||
        ![runId, projectId, releaseId].every((id) => typeof id === 'string' && isUuid(id)) ||
        observed.userId !== access.userId ||
        typeof access.orgRole !== 'string' ||
        (access.verifiedEmail !== null && typeof access.verifiedEmail !== 'string') ||
        !roles ||
        !roles.every((role) => PROJECT_ROLES.includes(role)) ||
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
        access: { ...access, roles },
        session: observed
    }
}
