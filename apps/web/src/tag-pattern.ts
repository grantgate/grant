// SPDX-License-Identifier: Apache-2.0
// What can be said of a tag pattern while it is written, by the engine the server matches with (RE2): that it
// cannot be read, or that it takes every tag. Which type takes which tag is asked of the server's tester.

import { ExpressionError, globMatches, re2FullMatch } from '@grantgate/expression'
import type { Words } from '@grantgate/words'

/** Tags with nothing in common but that none has a `/`, which `*` in a glob does not take. */
const FLAT_TAGS = ['a', 'Z9', '0', 'v1.2.3', 'release-2026.01', 'x_y+z@#', 'ต']
const PATH_TAGS = ['a/b', 'mobile/v1.2.3']

export interface PatternReading {
    /** Why the pattern cannot be used, in the engine's words. */
    wrong?: string
    /** Of `wrong`, where Grant wrote the sentence: RE2's own reason has no words. */
    words?: Words
    /** It takes every tag there is (`tags`), or every one that has no `/` (`flat`). */
    all?: 'tags' | 'flat'
}

export function readPattern(syntax: 'glob' | 'regex', value: string): PatternReading {
    if (value === '') return {}
    const takes = syntax === 'regex' ? re2FullMatch : globMatches

    try {
        // Every one is tried, not only until one is refused, so that a mistake is found by the first.
        const every = (tags: string[]) => tags.map((tag) => takes(tag, value)).every(Boolean)
        const [flat, paths] = [every(FLAT_TAGS), every(PATH_TAGS)]

        return flat ? { all: paths ? 'tags' : 'flat' } : {}
    } catch (error) {
        if (!(error instanceof ExpressionError)) throw error

        if (error.reason !== undefined) return { wrong: error.reason }

        return { wrong: error.message, ...(error.words && { words: error.words }) }
    }
}
