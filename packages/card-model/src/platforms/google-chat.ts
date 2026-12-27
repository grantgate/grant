// SPDX-License-Identifier: Apache-2.0
// CardDocument → Google Chat cardsV2 (.plan/08 §8.1, §9.2). Text widgets, section headers and fact labels
// take an HTML subset, so every character a value carries is escaped there; formatting comes only from
// the builder's markdown-lite.

import type { ChannelMode } from '@grantgate/config-model'
import { fitToBudget, mapChildren } from '../fit.ts'
import { STATUS_ICONS, strings } from '../i18n.ts'
import { sanitizeValue } from '../text.ts'
import type {
    ButtonPayload,
    CardDocument,
    CardIssue,
    PlatformRender,
    RenderedBlock,
    RenderedButton,
    RenderedChild,
    RichText
} from '../types.ts'

/** What Chat takes of one message, text and cards together: https://developers.google.com/workspace/chat/create-messages */
const MESSAGE_BYTES = 32_000
/** Left for what goes around a card as it is sent: a thread key, or the action that answers a press. */
const AROUND_BYTES = 1000

export const GOOGLE_CHAT_LIMITS = { widgets: 100, bytes: MESSAGE_BYTES - AROUND_BYTES } as const

/** In a card no shorter list brings within Chat's bytes, what each text never removed from it may take. */
const TEXT_BYTES = { header: 500, status: 500, label: 200, fallback: 1000 } as const

/** UTF-8, as the message is sent; the package takes the types of no runtime that has this. */
const { TextEncoder } = globalThis as unknown as {
    TextEncoder: new () => { encode(text: string): { length: number } }
}

const bytesOf = (text: string) => new TextEncoder().encode(text).length

export interface GoogleChatOptions {
    mode: ChannelMode
    /** A Workspace add-on's hook URL, or `grant` for a plain Chat app (08 §8.1). */
    buttonFunction: string
    /** Webhook mode: the signed link that opens the confirm page for a button (08 §10.2). */
    signedLink?: (payload: ButtonPayload) => string
}

type Json = Record<string, unknown>

export interface GoogleChatMessage {
    /**
     * What notifications and clients that cannot show cards display. The message has no `text`: Chat
     * would show it as a line above the card, repeating the card's header.
     */
    fallbackText: string
    cardsV2: Array<{ cardId: string; card: { header?: Json; sections: Json[] } }>
}

/** `&`, `<`, `>` and quotes become entities: no tags, links or mentions from a value. */
export const escapeChatHtml = (text: string) =>
    text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export function chatHtml(rich: RichText): string {
    return rich
        .map((inline) => {
            // Chat has no inline code style: code stays as plain text (08 §5).
            let html = escapeChatHtml(inline.text).replace(/\r?\n/g, '<br>')

            if (inline.bold) {
                html = `<b>${html}</b>`
            }

            if (inline.italic) {
                html = `<i>${html}</i>`
            }

            return inline.href ? `<a href="${escapeChatHtml(inline.href)}">${html}</a>` : html
        })
        .join('')
}

/** Where Chat makes a link of plain text: at a scheme's `://`, and at a dot before what could end a domain. */
const LINKING = /:(?=\/\/)|[.\u3002\uFF0E\uFF61](?=\p{L})/gu

/**
 * For the message's plain text: Chat reads `<users/…>` there as a mention, `*`, `_`, `~` as formatting and an
 * address as a link, so a zero-width space breaks every such sequence without changing what people read. What
 * was hidden in the text goes first. A link Grant means to give is written apart from this text, as it is.
 */
export const chatPlainText = (text: string) =>
    sanitizeValue(text)
        .replace(/[<*_~`]/g, '$&\u200B')
        .replace(LINKING, '$&\u200B')

/**
 * `*`, `~`, backticks, and `_` unless it is between two letters or digits; not the `*` of a keycap. A
 * zero-width space does not stop Markdown from pairing these (it is neither a space nor punctuation there), so
 * each is written as a character that looks like it and means nothing.
 */
const MARKS = /\*(?!\uFE0F?\u20E3)|[~`]|(?<![\p{L}\p{M}\p{N}])_|_(?![\p{L}\p{M}\p{N}])/gu
const LOOKALIKES: Record<string, string> = { '*': '\u2217', '~': '\u223C', '`': '\u02CB', _: '\u02CD' }
/** What a mention, a tag, a link, an entity or an escape needs right after it, and an inner `_` in Chat. */
const OPENING = /[<\]\\&_]/g
/** What Markdown links by itself besides an address: `www.`, and an email address. */
const BARE_LINK = /w(?=ww\.)|@(?=[\w-]+\.[\w-])/gi
/** A line that would be a heading, a quote, a list, a rule, a table or code. */
const BLOCK = /^(?:[ \t]*(?:[#>+\-=|:]|(?:\*|\d{1,9}[.)])(?:\s|$))| {4}| {0,3}\t)/

/**
 * For the `text` of an answer to a hook, which cannot say which markup syntax it is in: an app reads it as
 * Chat markup or as Markdown, as it is set, and neither may find a mention, formatting, a link or a block in
 * it. A `*`, `~`, backtick or `_` formats only in a pair, so one that is alone in the text stays as it is, to
 * be copied and searched. Each line but the last ends in two spaces, or Markdown would join it to the next.
 */
export function chatAnswerText(text: string): string {
    const shown = sanitizeValue(text)
    const paired = (mark: string) => shown.indexOf(mark) !== shown.lastIndexOf(mark)

    return shown
        .replace(MARKS, (mark) => (paired(mark) ? (LOOKALIKES[mark] as string) : mark))
        .replace(OPENING, (opening) => (opening === '_' && !paired('_') ? opening : `${opening}\u200B`))
        .replace(BARE_LINK, '$&\u200B')
        .replace(LINKING, '$&\u200B')
        .split(/\r\n?|\n/)
        .map((line) => line.trimEnd().replace(BLOCK, '\u200B$&'))
        .join('  \n')
}

/** A stable short id for a card key (cardId and threadKey). FNV-1a over UTF-16 code units, 32 bits. */
export function cardHash(key: string): string {
    let hash = 0x811c9dc5

    for (let i = 0; i < key.length; i++) {
        hash ^= key.charCodeAt(i)
        hash = Math.imul(hash, 0x01000193) >>> 0
    }

    return hash.toString(16).padStart(8, '0')
}

const RED = { red: 0.85, green: 0.19, blue: 0.15, alpha: 1 }

/** Every key the payload uses, as strings, plus the version (08 §9.2). */
export const chatParameters = (payload: ButtonPayload) => [
    { key: 'v', value: '1' },
    ...Object.entries(payload)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => ({ key, value: String(value) }))
]

function button(item: RenderedButton, options: GoogleChatOptions, grantUrl: string): Json {
    const style =
        item.style === 'danger'
            ? { type: 'FILLED', color: RED }
            : item.style === 'primary' || item.recommended
              ? { type: 'FILLED' }
              : { type: 'OUTLINED' }

    if (!item.payload) {
        return { text: item.label, ...style, onClick: { openLink: { url: item.url ?? grantUrl } } }
    }

    if (options.mode === 'webhook') {
        // Incoming webhooks cannot receive presses: the button opens Grant's confirm page instead.
        return {
            text: item.label,
            ...style,
            onClick: { openLink: { url: options.signedLink?.(item.payload) ?? grantUrl } }
        }
    }

    return {
        text: item.label,
        ...style,
        onClick: { action: { function: options.buttonFunction, parameters: chatParameters(item.payload) } }
    }
}

/** A list's lines; its title too when it is not the section header (a list inside a collapsible). */
function listHtml(
    list: Extract<RenderedChild, { type: 'list' }>,
    doc: CardDocument,
    titled: boolean
): string {
    const lines = list.items.map(chatHtml)

    if (titled && list.title) {
        lines.unshift(`<b>${escapeChatHtml(list.title)}</b>`)
    }

    if (list.more > 0) {
        lines.push(escapeChatHtml(strings(doc.locale).more(list.more)))
    }

    return lines.join('<br>')
}

function childWidgets(child: RenderedChild, doc: CardDocument, titled = true): Json[] {
    switch (child.type) {
        case 'text':
            return [{ textParagraph: { text: chatHtml(child.text) } }]
        case 'list':
            return [{ textParagraph: { text: listHtml(child, doc, titled) } }]
        case 'facts':
            return child.items.map((fact) => ({
                decoratedText: {
                    ...(fact.label && { topLabel: escapeChatHtml(fact.label) }),
                    text: fact.href
                        ? `<a href="${escapeChatHtml(fact.href)}">${escapeChatHtml(fact.value)}</a>`
                        : escapeChatHtml(fact.value),
                    wrapText: true
                }
            }))
    }
}

/** Widgets of one child block: a widget per fact, one for text or a list. */
const childCount = (child: RenderedChild) => (child.type === 'facts' ? child.items.length : 1)

/** Widgets per block, to count against the 100-widget budget. */
function widgetCount(blocks: RenderedBlock[]): number {
    return blocks.reduce((total, block) => {
        switch (block.type) {
            case 'header':
                return total
            case 'facts':
                return total + block.items.length
            case 'collapsible':
                return total + block.blocks.reduce((sum, child) => sum + childCount(child), 0)
            default:
                return total + 1
        }
    }, 0)
}

/** The message of these blocks of a card. */
function compose(
    doc: CardDocument,
    blocks: RenderedBlock[],
    options: GoogleChatOptions
): PlatformRender<GoogleChatMessage> {
    const warnings: CardIssue[] = []
    const sections: Json[] = []
    let current: Json[] = []
    let header: Json | undefined
    const close = () => {
        if (current.length > 0) {
            sections.push({ widgets: current })
            current = []
        }
    }

    for (const block of blocks) {
        switch (block.type) {
            case 'header':
                header ??= { title: block.title, ...(block.subtitle && { subtitle: block.subtitle }) }
                break
            case 'status':
                current.push({
                    decoratedText: {
                        startIcon: { materialIcon: { name: STATUS_ICONS[block.status].material } },
                        text: `<b>${escapeChatHtml(block.label)}</b>${block.text ? ` · ${escapeChatHtml(block.text)}` : ''}`
                    }
                })
                break
            case 'list':
                if (block.title) {
                    // A titled list starts its own section, with the title as the section header.
                    close()
                    sections.push({
                        header: escapeChatHtml(block.title),
                        widgets: childWidgets(block, doc, false)
                    })
                } else {
                    current.push(...childWidgets(block, doc))
                }
                break
            case 'text':
            case 'facts':
                current.push(...childWidgets(block, doc))
                break
            case 'collapsible': {
                const widgets = block.blocks.flatMap((child) => childWidgets(child, doc))

                close()
                sections.push({
                    header: escapeChatHtml(block.title),
                    collapsible: true,
                    // `preview` counts child blocks (08 §4.7); Chat counts widgets, and facts are one each.
                    uncollapsibleWidgetsCount: block.blocks
                        .slice(0, block.preview)
                        .reduce((sum, child) => sum + childCount(child), 0),
                    widgets
                })
                break
            }
            case 'divider':
                current.push({ divider: {} })
                break
            case 'image':
                current.push({ image: { imageUrl: block.url, altText: block.alt } })
                break
            case 'context':
                current.push({
                    textParagraph: { text: `<font color="#5f6368">${chatHtml(block.text)}</font>` }
                })
                break
            case 'actions':
                if (options.mode === 'webhook' && block.buttons.some((item) => item.payload)) {
                    warnings.push({
                        code: 'CARD-301',
                        message:
                            'Interactive buttons are not available in webhook mode; buttons open Grant instead'
                    })
                }

                current.push({
                    buttonList: { buttons: block.buttons.map((item) => button(item, options, doc.grantUrl)) }
                })
                break
            case 'links':
                current.push({
                    buttonList: {
                        buttons: block.items.map((link) => ({
                            text: link.label,
                            type: 'OUTLINED',
                            onClick: { openLink: { url: link.url } }
                        }))
                    }
                })
                break
        }
    }

    close()

    return {
        message: {
            fallbackText: chatPlainText(doc.fallbackText),
            cardsV2: [
                { cardId: `grant-${cardHash(doc.cardKey)}`, card: { ...(header && { header }), sections } }
            ]
        },
        warnings
    }
}

/** Every list cut to its first `kept` lines; the rest are counted in "… and N more". */
const cutLists = (blocks: RenderedBlock[], kept: number) =>
    mapChildren(blocks, (child) =>
        child.type === 'list' && child.items.length > kept
            ? { ...child, items: child.items.slice(0, kept), more: child.more + child.items.length - kept }
            : child
    )

/** The lists as long as they can be for the blocks to fit, or of one line each where none of that does. */
function shortenLists(blocks: RenderedBlock[], fits: (blocks: RenderedBlock[]) => boolean) {
    const lengths = blocks.flatMap((block) =>
        (block.type === 'collapsible' ? block.blocks : [block]).map((child) =>
            child.type === 'list' ? child.items.length : 0
        )
    )
    let low = 1
    let high = Math.max(1, ...lengths)

    while (low < high) {
        const middle = Math.ceil((low + high) / 2)

        if (fits(cutLists(blocks, middle))) low = middle
        else high = middle - 1
    }

    return cutLists(blocks, low)
}

/** Each list by its first line, which a list keeps however short it is cut. */
function listsOf(blocks: RenderedBlock[]) {
    const lists = new Map<RichText, RenderedChild>()

    mapChildren(blocks, (child) => {
        if (child.type === 'list' && child.items[0]) lists.set(child.items[0], child)

        return child
    })

    return lists
}

/** `text` in at most `limit` bytes, cut between code points: one character can be as long as it likes. */
function cutBytes(text: string, limit: number) {
    if (bytesOf(text) <= limit) return text

    let kept = ''
    let used = bytesOf('…')

    for (const point of text) {
        used += bytesOf(point)
        if (used > limit) break
        kept += point
    }

    return `${kept}…`
}

/** What no step removes, each text of it cut to its bytes. */
const cutProtected = (blocks: RenderedBlock[]) =>
    blocks.map((block): RenderedBlock => {
        switch (block.type) {
            case 'header':
                return {
                    ...block,
                    title: cutBytes(block.title, TEXT_BYTES.header),
                    ...(block.subtitle && { subtitle: cutBytes(block.subtitle, TEXT_BYTES.header) })
                }
            case 'status':
                return {
                    ...block,
                    label: cutBytes(block.label, TEXT_BYTES.status),
                    ...(block.text && { text: cutBytes(block.text, TEXT_BYTES.status) })
                }
            case 'actions':
                return {
                    ...block,
                    buttons: block.buttons.map((item) => ({
                        ...item,
                        label: cutBytes(item.label, TEXT_BYTES.label)
                    }))
                }
            case 'links':
                return {
                    ...block,
                    items: block.items.map((item) => ({
                        ...item,
                        label: cutBytes(item.label, TEXT_BYTES.label)
                    }))
                }
            default:
                return block
        }
    })

/** A card within Chat's widgets, and within its bytes: lists give way first, then blocks (08 §12.3). */
export function renderGoogleChat(
    doc: CardDocument,
    options: GoogleChatOptions
): PlatformRender<GoogleChatMessage> {
    const counted = fitToBudget(doc, widgetCount, GOOGLE_CHAT_LIMITS.widgets, 'Google Chat')
    let card = doc
    const size = (blocks: RenderedBlock[]) => bytesOf(JSON.stringify(compose(card, blocks, options).message))
    const fits = (blocks: RenderedBlock[]) => size(blocks) <= GOOGLE_CHAT_LIMITS.bytes
    let { blocks, warnings } = counted

    if (!fits(blocks)) {
        let whole = blocks

        blocks = shortenLists(whole, fits)

        // What is never removed is cut only where no list can make room for it.
        if (!fits(blocks)) {
            card = { ...doc, fallbackText: cutBytes(doc.fallbackText, TEXT_BYTES.fallback) }
            whole = cutProtected(whole)
            blocks = shortenLists(whole, fits)
        }

        if (!fits(blocks)) {
            const fewer = fitToBudget({ ...card, blocks }, size, GOOGLE_CHAT_LIMITS.bytes, 'Google Chat')
            const lists = listsOf(whole)

            // The lists that stayed take back what room the blocks that went have left.
            blocks = shortenLists(
                mapChildren(fewer.blocks, (child) =>
                    child.type === 'list' ? (lists.get(child.items[0] as RichText) ?? child) : child
                ),
                fits
            )
        }

        warnings = [
            {
                code: 'CARD-206',
                message: fits(blocks)
                    ? 'Card was larger than Google Chat allows; text or lists were shortened, or blocks removed'
                    : 'Card is larger than Google Chat allows with all that can be shortened or removed; Chat may refuse it'
            }
        ]
    }

    const composed = compose(card, blocks, options)

    return { message: composed.message, warnings: [...warnings, ...composed.warnings] }
}
