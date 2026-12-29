// SPDX-License-Identifier: Apache-2.0
// A Google Chat card message, drawn from what the message holds (cardsV2, .plan/08 §8.1): its header,
// sections and widgets, and the HTML its texts carry. Nothing on it can be pressed but the folding of a
// section, and no address is opened or fetched: the preview's releases are made up.

import type { GoogleChatMessage } from '@grantgate/card-model'
import { Button } from '@grantgate/ui'
import { createElement, type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'

type Json = Record<string, unknown>

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' }
const unescaped = (text: string) => text.replace(/&(?:amp|lt|gt|quot);/g, (each) => ENTITIES[each] as string)

/**
 * The HTML subset a text of a card is written in: `b`, `i`, `a`, `br` and `font`. Every `<` of a value is an
 * entity, so what starts a tag is one the renderer wrote.
 */
export function chatText(html: string): ReactNode[] {
    const root: ReactNode[] = []
    const open: Array<{ tag: string; href: string | undefined; into: ReactNode[] }> = []
    let key = 0
    const into = () => open.at(-1)?.into ?? root

    for (const part of html.split(/(<[^>]*>)/)) {
        if (part === '') continue
        if (part === '<br>') {
            into().push(<br key={key++} />)
        } else if (part.startsWith('</')) {
            const done = open.pop()
            if (!done) continue
            const props =
                done.tag === 'a'
                    ? { key: key++, className: 'chat__link', title: done.href }
                    : done.tag === 'font'
                      ? { key: key++, className: 'soft' }
                      : { key: key++ }
            into().push(
                createElement(done.tag === 'b' || done.tag === 'i' ? done.tag : 'span', props, ...done.into)
            )
        } else if (part.startsWith('<')) {
            const tag = /^<([a-z]+)/.exec(part)?.[1] ?? ''
            const href = /href="([^"]*)"/.exec(part)?.[1]
            open.push({ tag, href: href && unescaped(href), into: [] })
        } else {
            into().push(unescaped(part))
        }
    }

    return root
}

const textOf = (value: unknown) => (typeof value === 'string' ? value : '')
const objectAt = (value: unknown, name: string) => (value as Json | undefined)?.[name] as Json | undefined
const listAt = (value: unknown, name: string) => ((value as Json | undefined)?.[name] ?? []) as Json[]

function Widget({ widget }: { widget: Json }) {
    const { t } = useTranslation('build')

    if (widget.decoratedText) {
        const { startIcon, topLabel, text } = widget.decoratedText as Json

        return (
            <div className="chat__fact">
                {topLabel !== undefined && <small>{chatText(textOf(topLabel))}</small>}
                <p>
                    {startIcon !== undefined && (
                        <span
                            className="chat__dot"
                            data-icon={textOf(objectAt(startIcon, 'materialIcon')?.name)}
                            aria-hidden="true"
                        />
                    )}
                    {chatText(textOf(text))}
                </p>
            </div>
        )
    }
    if (widget.textParagraph) {
        return <p className="chat__words">{chatText(textOf(objectAt(widget, 'textParagraph')?.text))}</p>
    }
    if (widget.buttonList) {
        return (
            <ul className="chat__btns" aria-label={t('cards.buttons')}>
                {listAt(widget.buttonList, 'buttons').map((button, at) => (
                    <li
                        // biome-ignore lint/suspicious/noArrayIndexKey: two buttons may read the same.
                        key={at}
                        className={
                            button.color
                                ? 'chat__btn chat__btn--danger'
                                : button.type === 'FILLED'
                                  ? 'chat__btn chat__btn--main'
                                  : 'chat__btn'
                        }
                        title={textOf(objectAt(objectAt(button, 'onClick'), 'openLink')?.url) || undefined}
                    >
                        {textOf(button.text)}
                    </li>
                ))}
            </ul>
        )
    }
    if (widget.image) {
        const { altText, imageUrl } = widget.image as Json

        return (
            <p className="chat__image" title={textOf(imageUrl)}>
                {t('cards.image', { alt: textOf(altText) })}
            </p>
        )
    }

    return widget.divider ? <hr className="chat__rule" /> : null
}

function Section({ section }: { section: Json }) {
    const { t } = useTranslation('build')
    const [open, setOpen] = useState(false)
    const widgets = listAt(section, 'widgets')
    const folds = section.collapsible === true
    const always = folds ? Number(section.uncollapsibleWidgetsCount ?? 0) : widgets.length
    const shown = open ? widgets : widgets.slice(0, always)

    return (
        <div className="chat__part">
            {section.header !== undefined && <p className="chat__head">{chatText(textOf(section.header))}</p>}
            {shown.map((widget, at) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: widgets have no name, and keep their places.
                <Widget key={at} widget={widget} />
            ))}
            {folds && always < widgets.length && (
                <p>
                    <Button size="s" variant="quiet" aria-expanded={open} onClick={() => setOpen(!open)}>
                        {open ? t('cards.showLess') : t('cards.showMore')}
                    </Button>
                </p>
            )}
        </div>
    )
}

export function ChatCard({ message }: { message: GoogleChatMessage }) {
    return (
        <div className="chat">
            {message.cardsV2.map(({ cardId, card }) => (
                <div key={cardId} className="chat__card">
                    {card.header && (
                        <div className="chat__part">
                            <p className="chat__title">{textOf(card.header.title)}</p>
                            {card.header.subtitle !== undefined && (
                                <p className="soft small">{textOf(card.header.subtitle)}</p>
                            )}
                        </div>
                    )}
                    {card.sections.map((section, at) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: sections have no name, and keep their places.
                        <Section key={at} section={section} />
                    ))}
                </div>
            ))}
        </div>
    )
}
