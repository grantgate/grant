// SPDX-License-Identifier: Apache-2.0
// What the regexes of a config may come to together (CFG-409). The server answers nothing else while one is
// compiled, and a config has room for hundreds that each take a good while. So they have so many units, told
// by their text alone: the same document gets the same answer on every machine and every time.

import type { Segment } from '@grantgate/config-model'
import { compilingWithin, newPatternCap, OverCap } from '@grantgate/expression'
import { said } from '@grantgate/words'

/**
 * Units of the evaluation budget, about 100 ns each at the worst: some 6 s at that, and 3 s for the slowest
 * patterns measured. 100 rules with a conventional-commit regex each, 30 of them folding case, and 50 globs
 * come to about half. As each pattern costs a share of these at least (newPatternCap), some 900 distinct ones
 * fit. The search of every input default by its pattern comes off the same units.
 */
export const PATTERN_UNITS = 60_000_000

export const PATTERNS_TOO_LARGE = said('CFG-409.patterns', {
    message:
        'The patterns of this configuration are too many or too large together, so not all of them were judged, some earlier in it perhaps too. Shorten some or take some out, those with `(?i)` and wide ranges, or large counts such as `{1000}`, first. Where this names a default, shorten it or its pattern.'
})

/** One to a check. */
export function patternCap(units = PATTERN_UNITS) {
    const cap = newPatternCap(units)
    let first: Segment[] | undefined
    /** Notes `pointer` as the field, where the first pattern has been left out by the time it is checked. */
    const checked = (pointer: Segment[]) => {
        if (cap.refused > 0) first ??= pointer
    }

    return {
        /** Runs `check` with the regexes it compiles taken off this cap. */
        limit: <Result>(check: () => Result) => compilingWithin(cap, check),
        /** What `check` of the field at `pointer` answers; nothing, where a pattern of it was left out. */
        field<Result>(pointer: Segment[], check: () => Result): Result | undefined {
            try {
                return check()
            } catch (error) {
                if (!(error instanceof OverCap)) throw error

                return undefined
            } finally {
                checked(pointer)
            }
        },
        checked,
        /** Runs `check` and says whether a pattern was left out of what it compiled. */
        leaves(check: () => void) {
            const before = cap.refused
            check()

            return cap.refused > before
        },
        /** The first field that was not judged in full. */
        unchecked: () => first
    }
}

export type PatternCheck = ReturnType<typeof patternCap>
