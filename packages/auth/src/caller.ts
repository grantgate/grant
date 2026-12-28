// SPDX-License-Identifier: Apache-2.0
// Who made a request, as the audit log keeps it: the address the server resolved, and the user agent cut.

/** The longest user agent kept: a browser sends a few hundred bytes, and none needs more. */
export const MAX_USER_AGENT = 256

export interface AuthCaller {
    ip: string | null
    userAgent: string | null
}
