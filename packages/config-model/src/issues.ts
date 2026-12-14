// SPDX-License-Identifier: Apache-2.0
// Validation issues (.plan/03 §15). `path` names array items by id so people can read it
// (`actions[ota].label`); `pointer` keeps the raw segments so the builder can focus the field.

export type Severity = 'error' | 'warning'
export type Segment = string | number

export interface ConfigIssue {
    code: string
    severity: Severity
    path: string
    pointer: Segment[]
    message: string
    params?: Record<string, unknown>
}

/** Keys that identify an item in each kind of array, in order of preference. */
const IDENTITY_KEYS = ['id', 'key', 'name'] as const

export function identityOf(item: unknown): string | undefined {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        return undefined
    }

    const record = item as Record<string, unknown>

    for (const key of IDENTITY_KEYS) {
        const value = record[key]

        if (typeof value === 'string' && value !== '') {
            return value
        }
    }

    // Card templates have no id; what makes them unique is event, channel and release types (03 §12).
    if (typeof record.event === 'string') {
        const types = Array.isArray(record.releaseTypes)
            ? record.releaseTypes.map(String).sort().join(',')
            : ''
        return `${record.event}@${typeof record.channel === 'string' ? record.channel : '*'}:${types || '*'}`
    }

    return undefined
}

/** `actions[ota].guards.run`: array items by identity where they have one, by index otherwise. */
export function formatPath(document: unknown, pointer: readonly Segment[]): string {
    let out = ''
    let current: unknown = document

    for (const segment of pointer) {
        if (typeof segment === 'number') {
            const item = Array.isArray(current) ? current[segment] : undefined
            let identity: string | undefined
            try {
                const types = (item as { releaseTypes?: unknown } | undefined)?.releaseTypes
                if (
                    !Array.isArray(types) ||
                    (types.length <= 30 && types.every((type) => typeof type === 'string'))
                ) {
                    identity = identityOf(item)
                }
            } catch {
                // Invalid raw data may not have a usable identity. The pointer still identifies the field.
            }
            out += `[${identity && identity.length <= 120 ? identity : segment}]`
            current = item
        } else {
            out += out === '' ? segment : `.${segment}`
            current =
                current !== null && typeof current === 'object' && Object.hasOwn(current, segment)
                    ? (current as Record<string, unknown>)[segment]
                    : undefined
        }
    }

    return out
}

export function valueAt(document: unknown, pointer: readonly Segment[]): unknown {
    let current = document

    for (const segment of pointer) {
        if (current === null || typeof current !== 'object' || !Object.hasOwn(current, segment)) {
            return undefined
        }

        current = (current as Record<string | number, unknown>)[segment]
    }

    return current
}

export function configIssue(
    document: unknown,
    code: string,
    pointer: readonly Segment[],
    message: string,
    params?: Record<string, unknown>,
    severity: Severity = code.startsWith('CFG-7') ? 'warning' : 'error'
): ConfigIssue {
    return {
        code,
        severity,
        path: formatPath(document, pointer),
        pointer: [...pointer],
        message,
        ...(params ? { params } : {})
    }
}
