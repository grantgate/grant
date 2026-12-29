// SPDX-License-Identifier: Apache-2.0
// A Slack message, drawn from what it holds (Block Kit, .plan/08 §8.2): its blocks, and the mrkdwn its texts
// are written in. Nothing on it can be pressed, and no address is opened or fetched.

import type { SlackMessage } from '@grantgate/card-model'
import { createElement, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

type Json = Record<string, unknown>

/** After a mark of a value, so that it is read as itself. */
const AS_ITSELF = '\u200B'
const MARKS = { '*': 'b', _: 'i', '`': 'code' } as const

const unescaped = (text: string) =>
    text.replaceAll(AS_ITSELF, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')

/** The names the renderer writes before a status (`STATUS_ICONS`), as Slack draws them. */
export const STATUS_EMOJI: Readonly<Record<string, string>> = {
    ':clock3:': '\u{1F552}',
    ':raised_hand:': '\u270B',
    ':lock:': '\u{1F512}',
    ':arrows_counterclockwise:': '\u{1F504}',
    ':white_check_mark:': '\u2705',
    ':x:': '\u274C',
    ':no_entry_sign:': '\u{1F6AB}',
    ':hourglass:': '\u231B'
}
/** Only where the renderer puts one: before the bold word of a status. A name anywhere else stays text. */
const STATUS = /^:[a-z0-9_]+:(?= \*[^\u200B])/
const withStatus = (text: string) => text.replace(STATUS, (name) => STATUS_EMOJI[name] ?? name)

/** Where the mark that closes the one at `from` is; -1 where none does. */
function closing(text: string, from: number) {
    const mark = text[from] as string

    for (let at = text.indexOf(mark, from + 2); at >= 0; at = text.indexOf(mark, at + 1)) {
        // Inside code nothing is a value's mark.
        if (mark === '`' || text[at + 1] !== AS_ITSELF) return at
    }

    return -1
}

/**
 * The mrkdwn the Slack renderer writes: `<url|words>`, `*bold*`, `_italic_` and code. Every `<` of a value is
 * an entity and every mark of one has a zero-width space after it, so only the renderer's own are read.
 */
export function slackText(text: string): ReactNode[] {
    const out: ReactNode[] = []
    let plain = 0
    let key = 0
    const upTo = (at: number) => {
        if (at > plain) out.push(unescaped(text.slice(plain, at)))
    }

    for (let at = 0; at < text.length; at++) {
        const char = text[at] as string
        const link = char === '<' ? text.indexOf('>', at) : -1
        const end = char in MARKS && text[at + 1] !== AS_ITSELF ? closing(text, at) : -1

        if (link >= 0) {
            const [url = '', ...words] = text.slice(at + 1, link).split('|')

            upTo(at)
            out.push(
                <span key={key++} className="chat__link" title={url}>
                    {slackText(words.join('|') || url)}
                </span>
            )
            at = link
            plain = link + 1
        } else if (end >= 0) {
            const inside = text.slice(at + 1, end)

            upTo(at)
            out.push(
                createElement(
                    MARKS[char as keyof typeof MARKS],
                    { key: key++ },
                    ...(char === '`' ? [unescaped(inside)] : slackText(inside))
                )
            )
            at = end
            plain = end + 1
        }
    }
    upTo(text.length)

    return out
}

const textOf = (value: unknown) => (typeof value === 'string' ? value : '')
/** The words of a text object, as its type says they are read. */
function words(value: unknown) {
    const { type, text } = (value ?? {}) as Json

    return type === 'mrkdwn' ? slackText(withStatus(textOf(text))) : textOf(text)
}
const listAt = (block: Json, name: string) => (block[name] ?? []) as Json[]

function Block({ block }: { block: Json }) {
    const { t } = useTranslation('build')

    switch (block.type) {
        case 'header':
            return <p className="chat__title">{words(block.text)}</p>
        case 'section':
            return block.fields ? (
                <div className="chat__fields">
                    {listAt(block, 'fields').map((field, at) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: fields have no name, and keep their places.
                        <p key={at}>{words(field)}</p>
                    ))}
                </div>
            ) : (
                <p className="chat__words">{words(block.text)}</p>
            )
        case 'context':
            return (
                <p className="chat__context">
                    {listAt(block, 'elements').map((element, at) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: two elements may read the same.
                        <span key={at}>{words(element)}</span>
                    ))}
                </p>
            )
        case 'actions':
            return (
                <ul className="chat__btns" aria-label={t('cards.buttons')}>
                    {listAt(block, 'elements').map((button) => (
                        <li
                            key={textOf(button.action_id)}
                            className={
                                button.style === 'danger'
                                    ? 'chat__btn chat__btn--danger'
                                    : button.style === 'primary'
                                      ? 'chat__btn chat__btn--main'
                                      : 'chat__btn'
                            }
                            title={textOf(button.url) || undefined}
                        >
                            {words(button.text)}
                        </li>
                    ))}
                </ul>
            )
        case 'image':
            return (
                <p className="chat__image" title={textOf(block.image_url)}>
                    {t('cards.image', { alt: textOf(block.alt_text) })}
                </p>
            )
        case 'divider':
            return <hr className="chat__rule" />
        default:
            return null
    }
}

export function SlackCard({ message }: { message: SlackMessage }) {
    return (
        <div className="chat">
            <div className="chat__card">
                <div className="chat__part">
                    {message.blocks.map((block, at) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: blocks have no name, and keep their places.
                        <Block key={at} block={block} />
                    ))}
                </div>
            </div>
        </div>
    )
}
