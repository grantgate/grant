// SPDX-License-Identifier: Apache-2.0
// CEL conditions and `{{ path }}` templates (.plan/07). The CEL engine stays behind this module so it
// can be replaced without touching callers (D-04).

import { evaluate } from '@marcbachmann/cel-js'

/** Evaluate a boolean CEL condition, such as a rule's `when`, against a variable context. */
export function evaluateCondition(expression: string, context: Record<string, unknown>): boolean {
    const result = evaluate(expression, context)

    if (typeof result !== 'boolean') {
        throw new TypeError(`Condition must evaluate to a boolean, got ${typeof result}`)
    }

    return result
}
