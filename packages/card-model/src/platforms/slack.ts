// SPDX-License-Identifier: Apache-2.0
// CardDocument → Slack Block Kit (.plan/08 §8.2, §9.2). mrkdwn turns `<!channel>`, `<@U…>` and `<url|x>`
// into mentions and links, so `&`, `<` and `>` in every value are escaped; formatting characters in
// plain text are neutralised so a value cannot turn into bold or strike-through. Every text that has a
// Slack limit is fitted by grapheme or by whole list items, never cut through its markup.

import type { ChannelMode } from '@grantgate/config-model'
import { fitToBudget } from '../fit.ts'
import { STATUS_ICONS, strings } from '../i18n.ts'
import { graphemeLength, plainText, truncate, truncateRich } from '../text.ts'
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

/** Slack's own limits, in characters as Slack counts them. */
export const SLACK_LIMITS = {
    blocks: 50,
    sectionText: 3000,
    fieldsPerSection: 10,
    fieldText: 2000,
    contextText: 3000,
    headerText: 150,
    buttonText: 75,
    buttonValue: 2000,
    actionsElements: 25,
    contextElements: 10
} as const

export interface SlackOptions {
    mode: ChannelMode
    /** Webhook mode: the signed link that opens the confirm page for a button (08 §10.2). */
    signedLink?: (payload: ButtonPayload) => string
}

type Json = Record<string, unknown>

export interface SlackMessage {
    text: string
    blocks: Json[]
}

const ZWSP = '\u200B'

const entities = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** For mrkdwn: entities for `&<>`, and formatting characters that cannot pair up into markup. */
export const escapeSlack = (text: string) => entities(text).replace(/([*_~`])/g, `$1${ZWSP}`)

/** Inline code: nothing inside is formatted, and a backtick would end it early. */
const code = (text: string) => `\`${entities(text.replace(/`/g, "'"))}\``

/** The URL is https without spaces or angle brackets (render.ts); `|` would end it. */
const link = (url: string, label: string) => `<${url.replace(/\|/g, '%7C')}|${escapeSlack(label)}>`

export function mrkdwn(rich: RichText): string {
    return rich
        .map((inline) => {
            let text = inline.code ? code(inline.text) : escapeSlack(inline.text)

            if (inline.bold) {
                text = `*${text}*`
            }

            if (inline.italic) {
                text = `_${text}_`
            }

            return inline.href ? `<${inline.href.replace(/\|/g, '%7C')}|${text}>` : text
        })
        .join('')
}

/** mrkdwn of at most `limit` characters, shortening the text by grapheme, never its markup. */
function fitted(rich: RichText, limit: number): string {
    let text = mrkdwn(rich)
    let graphemes = graphemeLength(plainText(rich))

    while (text.length > limit && graphemes > 1) {
        graphemes = Math.max(1, Math.floor(graphemes * 0.9))
        text = mrkdwn(truncateRich(rich, graphemes).text)
    }

    return text.length > limit ? '…' : text
}

/** The longest grapheme cut of `text` whose `build(cut)` fits `limit` characters. */
function fitString(text: string, limit: number, build: (cut: string) => string = (cut) => cut): string {
    let graphemes = graphemeLength(text)
    let out = build(text)

    while (out.length > limit && graphemes > 1) {
        graphemes = Math.max(1, Math.floor(graphemes * 0.9))
        out = build(truncate(text, graphemes).text)
    }

    return out.length > limit ? build('…') : out
}

/** A list as mrkdwn within `limit`: items that do not fit are counted in "… and N more" instead. */
function listText(list: Extract<RenderedChild, { type: 'list' }>, doc: CardDocument, limit: number): string {
    const title = list.title ? `*${escapeSlack(list.title)}*\n` : ''
    const lines = list.items.map((item) => `• ${mrkdwn(item)}`)
    let hidden = list.more + list.items.length - lines.length
    const join = () =>
        `${title}${[...lines, ...(hidden > 0 ? [escapeSlack(strings(doc.locale).more(hidden))] : [])].join('\n')}`

    while (join().length > limit && lines.length > 1) {
        lines.pop()
        hidden++
    }

    return join().length <= limit
        ? join()
        : `${title}• ${fitted(list.items[0] ?? [], limit - title.length - 2)}`
}

function childBlocks(child: RenderedChild, doc: CardDocument): Json[] {
    switch (child.type) {
        case 'text':
            return [
                {
                    type: 'section',
                    text: { type: 'mrkdwn', text: fitted(child.text, SLACK_LIMITS.sectionText) }
                }
            ]
        case 'list':
            return [
                {
                    type: 'section',
                    text: { type: 'mrkdwn', text: listText(child, doc, SLACK_LIMITS.sectionText) }
                }
            ]
        case 'facts': {
            const fields = child.items.map((fact) => {
                const label = fact.label ? `*${escapeSlack(fact.label)}*\n` : ''
                const value = (text: string) =>
                    fact.href ? link(fact.href, text) : fact.mono ? code(text) : escapeSlack(text)

                return {
                    type: 'mrkdwn',
                    text: fitString(fact.value, SLACK_LIMITS.fieldText, (text) => `${label}${value(text)}`)
                }
            })
            const sections: Json[] = []

            // At most 10 fields per section: more facts continue in the next section.
            for (let i = 0; i < fields.length; i += SLACK_LIMITS.fieldsPerSection) {
                sections.push({ type: 'section', fields: fields.slice(i, i + SLACK_LIMITS.fieldsPerSection) })
            }

            return sections
        }
    }
}

const sectionsFor = (child: RenderedChild) =>
    child.type === 'facts' ? Math.ceil(child.items.length / SLACK_LIMITS.fieldsPerSection) : 1

const PREVIEW_ITEMS = 3

/**
 * What Slack shows of a collapsible, which it cannot collapse: the first `preview` child blocks, as Chat
 * shows them folded (08 §4.7). With no preview, the first child, a list of it cut to 3 items (08 §8.2).
 */
function previewChildren(block: Extract<RenderedBlock, { type: 'collapsible' }>): RenderedChild[] {
    if (block.preview > 0) {
        return block.blocks.slice(0, block.preview)
    }

    return block.blocks.slice(0, 1).map((child) =>
        child.type === 'list' && child.items.length > PREVIEW_ITEMS
            ? {
                  ...child,
                  items: child.items.slice(0, PREVIEW_ITEMS),
                  more: child.more + child.items.length - PREVIEW_ITEMS
              }
            : child
    )
}

/** Blocks per rendered block, to count against Slack's 50. */
function blockCount(blocks: RenderedBlock[]): number {
    return blocks.reduce((total, block) => {
        switch (block.type) {
            case 'header':
                return total + (block.subtitle ? 2 : 1)
            case 'text':
            case 'list':
            case 'facts':
                return total + sectionsFor(block)
            case 'collapsible':
                // A title section, the children shown and a "See all in Grant" context.
                return total + 2 + previewChildren(block).reduce((sum, child) => sum + sectionsFor(child), 0)
            default:
                return total + 1
        }
    }, 0)
}

function button(item: RenderedButton, n: number, doc: CardDocument): Json {
    const text = { type: 'plain_text', text: fitString(item.label, SLACK_LIMITS.buttonText), emoji: false }
    const style =
        item.style === 'danger'
            ? { style: 'danger' }
            : item.style === 'primary' || item.recommended
              ? { style: 'primary' }
              : {}

    return item.payload
        ? {
              type: 'button',
              text,
              action_id: `grant:${item.payload.op}:${n}`,
              value: JSON.stringify({ v: 1, ...item.payload }),
              ...style
          }
        : { type: 'button', text, action_id: `grant:link:${n}`, url: item.url ?? doc.grantUrl, ...style }
}

const context = (text: string): Json => ({
    type: 'context',
    elements: [{ type: 'mrkdwn', text: text.length > SLACK_LIMITS.contextText ? '…' : text }]
})

/**
 * Webhook mode's links, one context element each so no single text passes Slack's limit: a link too long
 * for an element is left out, and past 10 elements the last one opens Grant (`label`) instead.
 */
function linkContext(items: Array<{ url: string; label: string }>, doc: CardDocument, label: string): Json {
    const elements = items
        .map((item) => link(item.url, fitString(item.label, SLACK_LIMITS.buttonText)))
        .filter((text) => text.length <= SLACK_LIMITS.contextText)

    if (elements.length > SLACK_LIMITS.contextElements) {
        elements.splice(SLACK_LIMITS.contextElements - 1, Infinity, link(doc.grantUrl, label))
    }

    if (elements.length === 0) {
        elements.push(link(doc.grantUrl, label))
    }

    return { type: 'context', elements: elements.map((text) => ({ type: 'mrkdwn', text })) }
}

export function renderSlack(doc: CardDocument, options: SlackOptions): PlatformRender<SlackMessage> {
    const warnings: CardIssue[] = []
    const fit = fitToBudget(doc, blockCount, SLACK_LIMITS.blocks, 'Slack')
    const blocks: Json[] = []
    let buttons = 0
    let actionsBlocks = 0

    warnings.push(...fit.warnings)

    for (const block of fit.blocks) {
        switch (block.type) {
            case 'header':
                blocks.push({
                    type: 'header',
                    text: {
                        type: 'plain_text',
                        text: fitString(block.title, SLACK_LIMITS.headerText),
                        emoji: false
                    }
                })

                if (block.subtitle) {
                    blocks.push(context(fitString(block.subtitle, SLACK_LIMITS.contextText, escapeSlack)))
                }
                break
            case 'status':
                blocks.push(
                    context(
                        `${STATUS_ICONS[block.status].emoji} *${escapeSlack(block.label)}*${block.text ? ` · ${escapeSlack(block.text)}` : ''}`
                    )
                )
                break
            case 'text':
            case 'list':
            case 'facts':
                blocks.push(...childBlocks(block, doc))
                break
            case 'collapsible': {
                // Slack cannot collapse: show a preview and a way to see all (08 §8.2).
                warnings.push({
                    code: 'CARD-202',
                    message: 'Slack cannot collapse sections; showing a preview instead'
                })
                blocks.push({
                    type: 'section',
                    text: {
                        type: 'mrkdwn',
                        text: `*${fitString(block.title, SLACK_LIMITS.headerText, escapeSlack)}*`
                    }
                })

                for (const child of previewChildren(block)) {
                    blocks.push(...childBlocks(child, doc))
                }

                blocks.push(context(link(doc.grantUrl, strings(doc.locale).seeAll)))
                break
            }
            case 'divider':
                blocks.push({ type: 'divider' })
                break
            case 'image':
                blocks.push({ type: 'image', image_url: block.url, alt_text: fitString(block.alt, 2000) })
                break
            case 'context':
                blocks.push(context(fitted(block.text, SLACK_LIMITS.contextText)))
                break
            case 'actions': {
                if (options.mode === 'webhook') {
                    // No interactivity without the app: presses open Grant's confirm page as links (D-08.9).
                    if (block.buttons.some((item) => item.payload)) {
                        warnings.push({
                            code: 'CARD-301',
                            message:
                                'Interactive buttons are not available in webhook mode; buttons open Grant instead'
                        })
                    }

                    blocks.push(
                        linkContext(
                            block.buttons.map((item) => ({
                                url: item.payload
                                    ? (options.signedLink?.(item.payload) ?? doc.grantUrl)
                                    : (item.url ?? doc.grantUrl),
                                label: item.label
                            })),
                            doc,
                            strings(doc.locale).moreActions
                        )
                    )
                    break
                }

                actionsBlocks++
                blocks.push({
                    type: 'actions',
                    block_id: `grant-actions-${actionsBlocks}`,
                    elements: block.buttons
                        .slice(0, SLACK_LIMITS.actionsElements)
                        .map((item) => button(item, buttons++, doc))
                })
                break
            }
            case 'links':
                if (options.mode === 'webhook') {
                    blocks.push(linkContext(block.items, doc, strings(doc.locale).openInGrant))
                } else {
                    actionsBlocks++
                    blocks.push({
                        type: 'actions',
                        block_id: `grant-links-${actionsBlocks}`,
                        elements: block.items.map((item) => ({
                            type: 'button',
                            text: {
                                type: 'plain_text',
                                text: fitString(item.label, SLACK_LIMITS.buttonText),
                                emoji: false
                            },
                            action_id: `grant:link:${buttons++}`,
                            url: item.url
                        }))
                    })
                }
                break
        }
    }

    // The notification text is mrkdwn too: escaped like every other value.
    return { message: { text: escapeSlack(doc.fallbackText), blocks }, warnings }
}
