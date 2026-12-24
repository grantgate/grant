// SPDX-License-Identifier: Apache-2.0

const CLASS_NAME = /^[A-Za-z_$][\w$]{0,63}$/

/** The class of a thrown value, which unlike its message is safe to keep. */
export function classOf(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null) return undefined
    // Asked in a catch block: a value that refuses to say must not fail what was handling it.
    try {
        // From the prototype: a `constructor` property of the value itself is data, not its class.
        const name: unknown = Object.getPrototypeOf(error)?.constructor?.name
        return typeof name === 'string' && CLASS_NAME.test(name) ? name : undefined
    } catch {
        return undefined
    }
}
