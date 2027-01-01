// SPDX-License-Identifier: Apache-2.0
import type { Locale } from '@grantgate/card-model'
import type { RunDetail } from './ports.ts'

function elapsedSeconds({ startedAt, finishedAt }: Pick<RunDetail, 'startedAt' | 'finishedAt'>) {
    const start = startedAt?.getTime() ?? NaN
    const finish = finishedAt?.getTime() ?? NaN

    if (!Number.isFinite(start) || !Number.isFinite(finish) || finish < start) {
        return null
    }

    // Each Date's milliseconds are exact; the full difference may exceed the safe integer range.
    return (BigInt(finish) - BigInt(start)) / 1_000n
}

/** `gap` is what stands between a number and its unit, as the dashboard writes each language. */
const UNITS = {
    en: { gap: '', hour: 'h', minute: 'm', second: 's' },
    th: { gap: ' ', hour: 'ชม.', minute: 'นาที', second: 'วิ' }
} satisfies Record<Locale, Record<'gap' | 'hour' | 'minute' | 'second', string>>

function formatElapsed(durationSeconds: bigint, locale: Locale): string {
    const units = UNITS[locale]
    const hours = durationSeconds / 3_600n
    const minutes = (durationSeconds % 3_600n) / 60n
    const seconds = durationSeconds % 60n

    return [
        ...(hours > 0n ? [`${hours}${units.gap}${units.hour}`] : []),
        ...(hours > 0n || minutes > 0n ? [`${minutes}${units.gap}${units.minute}`] : []),
        `${seconds}${units.gap}${units.second}`
    ].join(' ')
}

/**
 * The timing portion of a finished run's card context (08 §6). These timestamps measure the time Grant
 * records, which need not be how long the provider worked: a run starts when Grant sent it or heard that it had
 * started, and finishes when Grant heard of that or, where the reconciler settled it, when the provider says it
 * did. Missing or invalid timing stays absent.
 * Supply an already scoped, finished snapshot; this neither reads runs nor authorizes delivery.
 */
export function finishedRunCardTiming(timing: Pick<RunDetail, 'startedAt' | 'finishedAt'>, locale: Locale) {
    const durationSeconds = elapsedSeconds(timing)
    return {
        run: { durationSeconds },
        result: { duration: durationSeconds === null ? null : formatElapsed(durationSeconds, locale) }
    }
}
