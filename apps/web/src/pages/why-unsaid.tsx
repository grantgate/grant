// SPDX-License-Identifier: Apache-2.0
// Why the last check gave no answer (see unsaidWords), with what is the server's in it worded as the server
// names it, and marked where it stays English.

import { useTranslation } from 'react-i18next'
import { unsaidWords } from '../rule-words.ts'
import { Finding, kept } from '../said.tsx'
import type { Unsaid } from './rule-check.ts'

/** Stands in the sentence where the finding goes: no message holds it. */
const GAP = '\uE000'

export function WhyUnsaid({ unsaid }: { unsaid: Unsaid }) {
    const { t } = useTranslation('build')
    const found = 'found' in unsaid ? unsaid.found : undefined
    // What the server said of a failed request; the page's own words for one are in its language already.
    const failed =
        (unsaid.kind === 'rulesFailed' || unsaid.kind === 'checkFailed') && !unsaid.terms && unsaid.detail
    const said = found ? <Finding issue={found} /> : failed ? kept(unsaid.words, 'detail', failed) : undefined
    if (!said) return unsaidWords(unsaid, t)

    const [before, after] = unsaidWords({ ...unsaid, detail: GAP }, t).split(GAP)

    return (
        <>
            {before}
            {said}
            {after}
        </>
    )
}
