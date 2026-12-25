// SPDX-License-Identifier: Apache-2.0
// What is said when a workflow reports one result of a run and its provider another (13 D-13.12). The
// provider's stands. The two can meet either way round: both are said here, so that they read the same.

import type { RunStatus } from '@grantgate/config-model'
import { CALLBACK_MISMATCH, CALLBACK_STATUSES, type CallbackStatus } from '@grantgate/core'
import type { GuardedCallbackResultStore, RunEventRow, RunStore } from '@grantgate/db'

type Log = { warn(fields: object, message: string): void }

/** The one log line: an id and the two statuses, nothing a workflow wrote. */
export function warnOfMismatch(
    log: Log,
    { runId, reported, provider }: { runId: string; reported: CallbackStatus; provider: RunStatus }
) {
    log.warn(
        { code: CALLBACK_MISMATCH, runId, reported, provider },
        'a workflow reported another result of a run than its provider, whose result stands'
    )
}

/** The first result a workflow reported that is not `provider`. */
function otherResult(events: readonly RunEventRow[], provider: RunStatus): CallbackStatus | undefined {
    for (const { type, actor, payload } of events) {
        if (type !== 'callback_event' || (actor !== 'run_token' && actor !== 'system:legacy_shim')) continue
        const said = CALLBACK_STATUSES.find((status) => status === payload.status)
        if (said && said !== provider) return said
    }
    return undefined
}

/**
 * Once the provider has ended a run: whether its workflow had already reported something else. A report that
 * comes after is compared where it is taken.
 */
export async function compareEarlierReports(
    {
        store,
        log
    }: {
        store: Pick<RunStore, 'listRunEvents'> & Pick<GuardedCallbackResultStore, 'recordCallbackMismatch'>
        log: Log
    },
    { id: runId, orgId }: { id: string; orgId: string },
    provider: RunStatus
) {
    const reported = otherResult(await store.listRunEvents(runId), provider)

    if (reported && (await store.recordCallbackMismatch({ runId, orgId, reported }))) {
        warnOfMismatch(log, { runId, reported, provider })
    }
}
