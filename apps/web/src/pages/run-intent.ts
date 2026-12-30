// SPDX-License-Identifier: Apache-2.0
// What a link to a run may ask its page to bring a person to (05 D-05.10): `?intent=approve|reject|cancel`.
// The word picks a place on the page and nothing else: it gives no right, and nothing is sent for it.

export const RUN_INTENTS = ['approve', 'reject', 'cancel'] as const

export type RunIntent = (typeof RUN_INTENTS)[number]

/** Any other value is ignored: the address bar is anyone's to write. */
export const readRunIntent = (value: unknown): RunIntent | undefined =>
    RUN_INTENTS.find((intent) => intent === value)

export function readRunPageSearch(search: Record<string, unknown>): { intent?: RunIntent } {
    const intent = readRunIntent(search.intent)

    return intent ? { intent } : {}
}
