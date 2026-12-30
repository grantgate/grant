// SPDX-License-Identifier: Apache-2.0
// What the server says, drawn: see server-words.ts for which language it is in.

import type { Words } from '@grantgate/words'
import { useTranslation } from 'react-i18next'
import { shownWords } from './server-words.ts'

/** A title and what follows it, on one line. */
export function Titled({ said }: { said: { title: string; detail: string; words?: Words | undefined } }) {
    // Drawn again when the language changes.
    useTranslation()
    const title = shownWords(said.words, 'title', said.title)
    const detail = shownWords(said.words, 'detail', said.detail)

    return (
        <>
            <strong lang={title.lang}>
                {title.text}
                {title.stop}
            </strong>{' '}
            <span lang={detail.lang}>{detail.text}</span>
        </>
    )
}

/** Why a rule speaks: its writer's words as they are, or what Grant says of the rule. */
export function RuleReason({ rule }: { rule: { reason: string; words?: Words | undefined } }) {
    useTranslation()
    // Without an id it is the writer's, in whatever language they wrote it.
    if (!rule.words) return rule.reason

    const reason = shownWords(rule.words, 'reason', rule.reason)

    return <span lang={reason.lang}>{reason.text}</span>
}
