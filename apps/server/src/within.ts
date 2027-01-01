// SPDX-License-Identifier: Apache-2.0
// An answer to a chat cannot wait on what is slow: the work is left where its time is up.

/** Within `ms` and before `signal` aborts, or undefined; `late` then tells the work to stop. */
export async function within<T>(
    ms: number,
    signal: AbortSignal,
    work: (late: () => boolean) => Promise<T>
): Promise<T | undefined> {
    const stop = AbortSignal.any([signal, AbortSignal.timeout(ms)])

    if (stop.aborted) return undefined

    const given = new Promise<undefined>((resolve) => {
        stop.addEventListener('abort', () => resolve(undefined), { once: true })
    })

    return await Promise.race([work(() => stop.aborted), given])
}
