// SPDX-License-Identifier: Apache-2.0
// Limits of the github.workflow_dispatch executor (.plan/11 §17.4).

import { said, type Words } from '@grantgate/connector-sdk'

export const GRANT_CONTEXT_INPUT = 'grant_context'
export const MAX_INPUTS = 25
/** Grant's own limit, below GitHub's, for every input key and value together. */
export const MAX_INPUT_BYTES = 60 * 1024

/**
 * The env var a snippet reads an input through. Prefixed, so that no input name is a variable the shell or the
 * runner reads: a job's `PATH` would take every step's away. Not `INPUT_`: that is how the runner hands an
 * action its inputs, and a job's `INPUT_REF` would be read by a step that leaves `ref` out, checkout for one.
 */
export const envName = (key: string) => `GRANT_INPUT_${key.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`

/** GitHub's rule for workflow_dispatch input names. */
export const INPUT_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/

export interface InputNameProblem {
    code:
        | 'executor.github.invalid_input_name'
        | 'executor.github.reserved_input'
        | 'executor.github.input_name_collision'
    message: string
    /** Which sentence the message is, where Grant has an id for it. */
    words?: Words
}

/**
 * Names GitHub would refuse, names that are or look like grant_context, and names that the snippet would
 * turn into the same env var (`a-b` and `a_b` both read `A_B`), which makes a duplicate YAML key.
 */
export function inputNameProblems(keys: readonly string[]): InputNameProblem[] {
    const problems: InputNameProblem[] = []
    const seen = new Map<string, string>([[envName(GRANT_CONTEXT_INPUT), GRANT_CONTEXT_INPUT]])

    for (const key of keys) {
        if (!INPUT_NAME.test(key)) {
            problems.push({
                code: 'executor.github.invalid_input_name',
                ...said('executor.github.invalid_input_name', {
                    params: { key },
                    message: `"${key}" cannot be a GitHub workflow input. Use letters, digits, - and _, starting with a letter or _.`
                })
            })
            continue
        }

        const env = envName(key)
        const other = seen.get(env)

        if (other === GRANT_CONTEXT_INPUT) {
            problems.push({
                code: 'executor.github.reserved_input',
                ...(key === GRANT_CONTEXT_INPUT
                    ? said('executor.github.reserved_input.set_by_grant', {
                          message: `"${GRANT_CONTEXT_INPUT}" is set by Grant. Rename this input.`
                      })
                    : said('executor.github.reserved_input.too_close', {
                          params: { key },
                          message: `"${key}" is too close to "${GRANT_CONTEXT_INPUT}", which Grant sets. Rename this input.`
                      }))
            })
        } else if (other !== undefined) {
            problems.push({
                code: 'executor.github.input_name_collision',
                ...said('executor.github.input_name_collision', {
                    params: { other, key, env },
                    message: `"${other}" and "${key}" would both be read as ${env} in the workflow. Rename one of them.`
                })
            })
        } else {
            seen.set(env, key)
        }
    }

    return problems
}
