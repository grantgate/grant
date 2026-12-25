// SPDX-License-Identifier: Apache-2.0
// What a signed-in person writes on a run that is worked on in Grant (.plan/11 §19): for now, a tick of its
// checklist. The server judges who they are and what they may do; the write checks all of it again.

import { isStorableText, type OrgScope } from '@grantgate/core'
import { isUuid } from './config-store.ts'
import { approvalSessionParameters, type RunWriteSession } from './run-approval-session.ts'
import { projectAccessEvidence } from './run-replay-expiry.ts'
import type { ProjectAccessSnapshot } from './store.ts'

/** Internal commit input, assembled only after the server found that this person may work on the run. */
export interface EvaluatedRunWork {
    runId: string
    projectId: string
    /** The published revision the person was judged by: still the published one at the write. */
    publishedRevisionId: string
    session: RunWriteSession
    /** What the person was judged from. The write needs exactly this to hold still. */
    access: ProjectAccessSnapshot
}

export interface EvaluatedTick extends EvaluatedRunWork {
    itemId: string
    checked: boolean
}

export type TickOutcome = 'recorded' | 'unchanged' | 'stale'

/**
 * A write needs the run to be `running` and looks at no time limit: what a person says counts past it until
 * something ends the run, and once it has ended, nothing more is taken.
 */
export interface RunWorkStore {
    /**
     * Ticks or unticks one item of a running checklist, merged into what the run keeps in the same write, so
     * that ticks of other items made meanwhile stay. `recorded`: done, with its `checklist_item` event.
     * `unchanged`: the item already was so, and nothing was written. `stale`: the run, the session, the access
     * or the published revision no longer match, the project is archived, or the input could never be stored;
     * nothing was written, so read and judge again. Errors as commitRunCancellation.
     */
    commitChecklistTick(scope: OrgScope, input: EvaluatedTick): Promise<TickOutcome>
}

/** Validate and capture what a write was judged from, before the adapter waits for it. */
function prepareRunWork(scope: OrgScope, input: EvaluatedRunWork) {
    const { runId, projectId, publishedRevisionId } = input
    const session = input.session && approvalSessionParameters(scope, input.session)
    // No qualifying roles are named: the roles must be exactly the ones read.
    const held = session && projectAccessEvidence(session.userId, input.access, undefined)
    if (
        !session ||
        !held ||
        ![runId, projectId, publishedRevisionId].every((id) => typeof id === 'string' && isUuid(id)) ||
        // The actor and the run are named by these ids as stored: canonical, as in a cancellation.
        runId !== runId.toLowerCase() ||
        session.userId !== session.userId.toLowerCase()
    )
        return undefined

    return {
        orgId: session.orgId,
        runId,
        projectId,
        publishedRevisionId,
        session,
        access: held.access,
        actor: `user:${session.userId}`
    }
}

export type PreparedRunWork = NonNullable<ReturnType<typeof prepareRunWork>>

export function prepareChecklistTick(scope: OrgScope, input: EvaluatedTick) {
    const work = prepareRunWork(scope, input)
    const { itemId, checked } = input
    if (
        !work ||
        typeof itemId !== 'string' ||
        !itemId ||
        !isStorableText(itemId) ||
        typeof checked !== 'boolean'
    )
        return undefined

    return Object.freeze({ ...work, itemId, checked, payload: JSON.stringify({ itemId, checked }) })
}
