// SPDX-License-Identifier: Apache-2.0
// What a run is later looked for with (11 §7 `correlate`): the request it was sent with, kept on its claim's
// event. It is what was sent, whatever has changed in the project or the release since.

import type { DispatchRequest } from '@grantgate/connector-sdk'

/** The request without its token, its mapped values or anyone's name, as JSON can hold it. */
export function lookupOf(request: DispatchRequest): Record<string, unknown> {
    const { grantContext: _token, mapping: _values, run, ...rest } = request
    const kept = { ...rest, run: { ...run, actor: { id: run.actor.id, label: '' } } }

    return JSON.parse(
        JSON.stringify(kept, (_key, value) => (typeof value === 'bigint' ? Number(value) : value))
    )
}

/** The request to look with, from the run's latest claim, or undefined when that kept none. */
export function lookedFor(
    events: readonly { type: string; payload: Record<string, unknown> }[]
): DispatchRequest | undefined {
    const claim = events.findLast(({ type }) => type === 'dispatch_attempt')
    const kept = claim?.payload.lookup as Partial<DispatchRequest> | undefined

    return kept?.run?.id && kept.config !== undefined
        ? { ...(kept as DispatchRequest), mapping: { kind: 'none' } }
        : undefined
}
