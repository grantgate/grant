// SPDX-License-Identifier: Apache-2.0
// Why the last check gave no answer (see unsaidWords), with what is the server's in it worded as the server
// names it, and marked where it stays English.

import type { Joined } from '@grantgate/words'
import { useTranslation } from 'react-i18next'
import { unsaidWords } from '../rule-words.ts'
import { Checked, Finding, kept } from '../said.tsx'
import type { Unsaid } from './rule-check.ts'

/** Stands in the sentence where the finding goes: no message holds it. */
const GAP = '\uE000'

export function WhyUnsaid({ unsaid }: { unsaid: Unsaid }) {
    const { t } = useTranslation('build')
    const found = 'found' in unsaid ? unsaid.found : undefined
    // What the server said of a failed request; the page's own words for one are in its language already.
    const failed =
        (unsaid.kind === 'rulesFailed' || unsaid.kind === 'checkFailed') && !unsaid.terms && unsaid.detail
    const words = 'words' in unsaid ? unsaid.words : undefined
    // A sample that is no release is refused as the release would be: a message and what to do about it.
    const asRelease = typeof words === 'object' && words !== null && 'message' in words
    const said = found ? (
        <Finding issue={found} />
    ) : !failed ? undefined : asRelease ? (
        <Checked message={failed} words={words as Joined} />
    ) : (
        kept(words, 'detail', failed)
    )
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
