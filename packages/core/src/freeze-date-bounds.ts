// SPDX-License-Identifier: Apache-2.0

import { rfc3339 } from '@grantgate/config-model'

const MAX_SPAN_MS = 30 * 86_400_000

function instant(value: unknown): { ms: number; next: number } | undefined {
    const parsed = rfc3339.safeParse(value)
    if (!parsed.success) return undefined
    const fraction = /\.\d{3}(\d+)/.exec(parsed.data)
    const extra = fraction?.[1] ?? ''
    const tailOffset = fraction ? fraction.index + 4 : 0
    const normalized = extra
        ? parsed.data.slice(0, tailOffset) + parsed.data.slice(tailOffset + extra.length)
        : parsed.data
    const ms = Date.parse(normalized)
    if (!Number.isFinite(ms)) return undefined
    // Do not open or close the guard before the configured instant, even for revisions
    // whose span is within 30 days only at the precision the schema validates.
    return { ms, next: ms + (/[1-9]/.test(extra) ? 1 : 0) }
}

/** Validate the span as in the config schema, then map [start, end) onto a millisecond clock. */
export function freezeDateBounds(
    start: unknown,
    end: unknown
): { startMs: number; endMs: number } | undefined {
    const from = instant(start)
    const to = instant(end)
    if (!from || !to) return undefined
    // Preserve the schema's millisecond duration check for existing published revisions.
    const span = to.ms - from.ms
    if (span <= 0 || span > MAX_SPAN_MS) return undefined
    return { startMs: from.next, endMs: to.next }
}
