// SPDX-License-Identifier: Apache-2.0
// What a channel's target may not be.

/**
 * Whether a target holds an address, or a part of one, where the name of a secret or of a place is to stand. It
 * may be the whole credential a webhook posts with, so such a target is never sent to, quoted or logged.
 */
export const holdsAddress = (target: string) => /:\/\/|[?&=]/.test(target)
