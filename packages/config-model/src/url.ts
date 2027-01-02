// SPDX-License-Identifier: Apache-2.0
// Whether a text holds a URL, which may carry the credential that is all it takes to use it.

/** A scheme, with either kind of slash, or a part of a query. */
const URL_PART = /:[/\\]{2}|[?&=]/
/** How often a target encoded over again is read through. */
const ENCODINGS = 4

/** Whether a text holds a URL or a part of one, as it is written or percent-encoded. */
export function holdsUrl(written: string) {
    let read = written

    for (let times = 0; times <= ENCODINGS; times += 1) {
        if (URL_PART.test(read)) return true
        const decoded = read.replace(/%([0-9a-f]{2})/gi, (_, code) =>
            String.fromCharCode(Number.parseInt(code, 16))
        )
        if (decoded === read) break
        read = decoded
    }

    return false
}
