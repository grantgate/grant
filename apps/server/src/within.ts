// SPDX-License-Identifier: Apache-2.0
// An answer to a chat cannot wait on what is slow: the work is left where its time is up.

/** Within `ms` and before `signal` aborts, or undefined; `late` then tells the work to stop. */
export async function within<T>(
    ms: number,
    signal: AbortSignal,
    work: (late: () => boolean) => Promise<T>
): Promise<T | undefined> {
    if (signal.aborted) return undefined

    const limit = new AbortController()
    // A timer of its own, not `AbortSignal.timeout`: a test's fake time moves this one.
    const timer = setTimeout(() => limit.abort(), ms)
    const stop = AbortSignal.any([signal, limit.signal])
    const given = new Promise<undefined>((resolve) => {
        stop.addEventListener('abort', () => resolve(undefined), { once: true })
    })

    try {
        return await Promise.race([work(() => stop.aborted), given])
    } finally {
        clearTimeout(timer)
    }
}
