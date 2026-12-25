// SPDX-License-Identifier: Apache-2.0
// Whether the values that are null already keep a condition from ever being true, judged by CEL's own
// meaning (`judgeNames`) and never by its words or by the engine's error.

import type { ContextId } from './contexts.ts'
import { judgeNames } from './names.ts'

type Path = ReadonlyArray<string | number>

const valueAt = (activation: Record<string, unknown>, path: Path) =>
    path.reduce<unknown>(
        (value, key) =>
            value !== null && typeof value === 'object' && Object.hasOwn(value, key)
                ? (value as Record<string | number, unknown>)[key]
                : undefined,
        activation
    )

/**
 * Whether `source` can never be true with the values of `activation` that are null taken as null: nothing
 * under one is there to be read, and neither `in` nor a comprehension can look in it. Every other name is
 * taken to be there, and a function or operator given a null to be able to answer anything. False where the
 * condition could not be true without the nulls either.
 */
export function nullRulesOutTrue(
    source: string,
    context: ContextId,
    activation: Record<string, unknown>
): boolean {
    const canBeTrue = (isNull: (path: Path) => boolean) =>
        judgeNames(source, context, (path, length, in_, notNull) => {
            const holder = in_ === 'map' || in_ === 'range' ? length : length - 1

            return !notNull && isNull(path.slice(0, holder)) ? 'never' : 'always'
        }).canBeTrue

    return !canBeTrue((path) => valueAt(activation, path) === null) && canBeTrue(() => false)
}
