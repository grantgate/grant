// SPDX-License-Identifier: Apache-2.0
// Why the last check gave no answer (see unsaidWords), with the finding it quotes worded as findings are.

import { useTranslation } from 'react-i18next'
import { unsaidWords } from '../rule-words.ts'
import { Finding } from '../said.tsx'
import type { Unsaid } from './rule-check.ts'

/** Stands in the sentence where the finding goes: no message holds it. */
const GAP = '\uE000'

export function WhyUnsaid({ unsaid }: { unsaid: Unsaid }) {
    const { t } = useTranslation('build')
    const found = 'found' in unsaid ? unsaid.found : undefined
    if (!found) return unsaidWords(unsaid, t)

    const [before, after] = unsaidWords({ ...unsaid, detail: GAP }, t).split(GAP)

    return (
        <>
            {before}
            <Finding issue={found} />
            {after}
        </>
    )
}
