// SPDX-License-Identifier: Apache-2.0
// What the server says, drawn: see server-words.ts for which language it is in.

import type { Joined, Words } from '@grantgate/words'
import { Fragment, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { type Shown, shownCheck, shownWords } from './server-words.ts'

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

/** A title closed as a sentence, and what the page says after it. */
export function sentenceThen(
    { title, words }: { title: string; words?: Words | undefined },
    ...more: Array<string | false | null | undefined>
): ReactNode {
    const said = shownWords(words, 'title', title)
    const closed = `${said.text}${said.stop}`
    const rest = more.filter(Boolean).join(' ')
    // What the page adds is in its own language, so English is marked around the title only.
    if (!said.lang) return rest ? `${closed} ${rest}` : closed

    return (
        <>
            <span lang={said.lang}>{closed}</span>
            {rest && ` ${rest}`}
        </>
    )
}

/** A field of what the server wrote and kept, marked where it is English in a page of another language. */
export function kept(words: unknown, field: 'message' | 'detail' | 'hint', english: string): ReactNode {
    return drawn(shownWords(words as Words | Joined | undefined, field, english))
}

/** What is shown, each English part of it marked. */
function drawn(said: Pick<Shown, 'text' | 'lang' | 'parts'>): ReactNode {
    if (said.parts) {
        return inLine(
            ...said.parts.map(({ text, lang }) =>
                lang ? (
                    <span key={text} lang={lang}>
                        {text}
                    </span>
                ) : (
                    text
                )
            )
        )
    }

    return said.lang ? <span lang={said.lang}>{said.text}</span> : said.text
}

/** Sentences one after another: one string where each of them is, and undefined where there is none. */
export function inLine(...parts: ReactNode[]): ReactNode {
    const shown = parts.filter(Boolean)
    if (shown.length === 0) return undefined
    if (shown.every((part) => typeof part === 'string')) return shown.join(' ')

    return shown.map((part, at) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the sentences of one record do not move
        <Fragment key={at}>
            {at > 0 && ' '}
            {part}
        </Fragment>
    ))
}

/** Why a rule speaks: its writer's words as they are, or what Grant says of the rule. */
export function RuleReason({ rule }: { rule: { reason: string; words?: Words | undefined } }) {
    useTranslation()
    // Without an id it is the writer's, in whatever language they wrote it.
    if (!rule.words) return rule.reason

    const reason = shownWords(rule.words, 'reason', rule.reason)

    return <span lang={reason.lang}>{reason.text}</span>
}

/**
 * What a check found, the one way a page words it: in its own language where Grant names the sentence, and
 * marked as English where it does not. `show` draws each sentence.
 */
export function Finding({
    issue,
    show = (text) => text
}: {
    issue: { message: string; words?: Words | Joined | undefined }
    show?: (text: string) => ReactNode
}) {
    useTranslation()
    const said = shownWords(issue.words, 'message', issue.message)

    return inLine(
        ...(said.parts ?? [said]).map(({ text, lang }) =>
            lang ? (
                <span key={text} lang={lang}>
                    {show(text)}
                </span>
            ) : (
                show(text)
            )
        )
    )
}

/** What a connection's test found: the message and what to do about it, marked where it stays English. */
export function Checked({ message, words }: { message: string; words?: Words | Joined | undefined }) {
    useTranslation()

    return drawn(shownCheck(words, message))
}

/** What is wrong with a value: the server's issues have a code, and this page's own are in its language. */
export function IssueMessage({ issue }: { issue: { code?: string; message: string; words?: Words } }) {
    useTranslation()
    if (!issue.code) return issue.message

    const message = shownWords(issue.words, 'message', issue.message)

    return <span lang={message.lang}>{message.text}</span>
}
