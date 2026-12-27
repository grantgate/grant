// SPDX-License-Identifier: Apache-2.0
// Which answers to a dispatch say no and nothing else. Any other may come after the request was taken on,
// among them other 4xx: a proxy's 408 after it passed the request on, a 409 for what is already under way, a
// 425. A send so answered may have started a run, so it is not taken for one that never left.

const PLAIN_REFUSALS: ReadonlySet<number> = new Set([
    400, 401, 402, 403, 404, 405, 406, 407, 410, 411, 412, 413, 414, 415, 421, 422, 426, 428, 429, 431, 451
])

export const isPlainRefusal = (status: number | null | undefined) => PLAIN_REFUSALS.has(status ?? 0)
