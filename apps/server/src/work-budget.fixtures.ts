// SPDX-License-Identifier: Apache-2.0
// For tests of what the conditions of one unit of work may take together. A file that mocks core with
// `budgetedCore` sets `budget.units`, and gets the real figure back after each test.

import { afterEach } from 'vitest'

export const budget = {
    /** What a unit of work may take where it is made with no figure; undefined for what it may as it is. */
    units: undefined as number | undefined,
    /** How many units of work have been made. */
    made: 0
}

/** Some 1,000 units to ask: 1,500 have room for one such condition and not for two. */
export const COSTLY = `[${Array.from({ length: 100 }, (_, n) => n)}].all(n, n >= 0)`

export async function budgetedCore(original: () => Promise<unknown>) {
    const real = (await original()) as typeof import('@grantgate/core')

    return {
        ...real,
        newWorkBudget: (units?: number) => {
            budget.made++
            return real.newWorkBudget(units ?? budget.units)
        }
    }
}

afterEach(() => {
    budget.units = undefined
})
