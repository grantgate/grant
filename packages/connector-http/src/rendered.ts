// SPDX-License-Identifier: Apache-2.0
// The executor config as `render` of @grantgate/expression returns it (.plan/07 §11.4): text, with secrets
// still by name. Read by shape, as a connector does not import the renderer.

import { isPlain, type Part, type Read } from './config.ts'

/** A `SecretRef`: an object of a class of its own that names a secret. */
const refOf = (value: unknown): Part | undefined => {
    const name = isPlain(value) ? undefined : (value as { name?: unknown } | null | undefined)?.name

    return typeof name === 'string' ? { secret: name } : undefined
}

/** Text, a `SecretRef`, or a `SecretString` of `parts`. Only class instances count, so no config passes for one. */
export const rendered: Read = (value) => {
    if (typeof value === 'string') return [value]
    if (typeof value !== 'object' || value === null || isPlain(value) || Array.isArray(value)) {
        return undefined
    }

    const { parts } = value as { parts?: unknown }
    const out = (Array.isArray(parts) ? parts : [value]).map((part) =>
        typeof part === 'string' ? part : refOf(part)
    )

    return out.every((part) => part !== undefined) ? out : undefined
}
