// SPDX-License-Identifier: Apache-2.0
// Whatever SafeFetch or the key reader fails with is read in the reader's language, and says no more there
// than its English.

import { untold } from '@grantgate/words/testing'
import { expect } from 'vitest'
import { ConnectorError } from './errors.ts'

function rethrow(error: unknown): never {
    if (error instanceof ConnectorError) {
        const { hint, words } = error.options
        expect(untold({ message: error.message, hint, words })).toEqual([])
    }
    throw error
}

/** `call`, with what it throws or rejects with checked. */
export const told =
    <A extends unknown[], R>(call: (...args: A) => R) =>
    (...args: A): R => {
        try {
            const result = call(...args)

            return result instanceof Promise ? (result.catch(rethrow) as R) : result
        } catch (error) {
            return rethrow(error)
        }
    }
