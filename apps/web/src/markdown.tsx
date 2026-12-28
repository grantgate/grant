// SPDX-License-Identifier: Apache-2.0
// The small part of Markdown our notes use: headings, lists, bold, code and paragraphs, built as React
// elements and never as HTML. Links are shown as their words and address, not made pressable: a template
// readme is outside text.

import type { ReactNode } from 'react'

const HEADINGS = ['h3', 'h4', 'h5', 'h6', 'h6', 'h6'] as const
const HEADING = /^(#{1,6})\s+(.+)$/
const LIST = /^\s*(?:(-)|(\*)|(\d+)\.)\s+(.+)$/
const INLINE = /(\*\*.+?\*\*|`[^`]+`|\[[^\]]+\]\([^)]*\))/g

/** The inline parts: bold, code and links as text. Nothing is ever taken as HTML. */
function inline(text: string, key: string): ReactNode[] {
    const parts: ReactNode[] = []
    let at = 0

    for (const match of text.matchAll(INLINE)) {
        if (match.index === undefined) continue
        if (match.index > at) parts.push(text.slice(at, match.index))
        const value = match[0]

        if (value.startsWith('**') && value.endsWith('**')) {
            parts.push(
                <strong key={`${key}-${match.index}`}>{inline(value.slice(2, -2), `${key}-b`)}</strong>
            )
        } else if (value.startsWith('`') && value.endsWith('`')) {
            parts.push(<code key={`${key}-${match.index}`}>{value.slice(1, -1)}</code>)
        } else {
            const link = /^\[([^\]]+)\]\(([^)]*)\)$/.exec(value)
            const label = link?.[1] ?? value
            const address = link?.[2] ?? ''

            parts.push(
                <span key={`${key}-${match.index}`}>
                    {label}
                    {address && address !== label && ` (${address})`}
                </span>
            )
        }

        at = match.index + value.length
    }

    if (at < text.length) parts.push(text.slice(at))

    return parts
}

type Block =
    | { kind: 'heading'; level: number; text: string }
    | { kind: 'paragraph'; text: string }
    | { kind: 'list'; ordered: boolean; items: string[] }

function blocksOf(text: string): Block[] {
    const blocks: Block[] = []
    const lines = text.replace(/\r\n/g, '\n').split('\n')
    let paragraph: string[] = []
    let list: { ordered: boolean; items: string[] } | null = null

    const endParagraph = () => {
        if (paragraph.length > 0) blocks.push({ kind: 'paragraph', text: paragraph.join(' ') })
        paragraph = []
    }
    const endList = () => {
        if (list) blocks.push({ kind: 'list', ...list })
        list = null
    }

    for (const line of lines) {
        if (line.trim() === '') {
            endParagraph()
            endList()
            continue
        }

        const heading = HEADING.exec(line)
        if (heading) {
            endParagraph()
            endList()
            blocks.push({ kind: 'heading', level: (heading[1] ?? '').length, text: heading[2] ?? '' })
            continue
        }

        const item = LIST.exec(line)
        if (item) {
            endParagraph()
            const ordered = item[3] !== undefined
            if (!list || list.ordered !== ordered) {
                endList()
                list = { ordered, items: [] }
            }
            list.items.push(item[4] ?? '')
            continue
        }

        endList()
        paragraph.push(line.trim())
    }

    endParagraph()
    endList()
    return blocks
}

/** The notes as elements: one paragraph, heading or list at a time, with no HTML inside. */
export function Markdown({ text }: { text: string }) {
    const blocks = blocksOf(text)

    return (
        <div className="space-y-2 text-sm">
            {blocks.map((block, at) => {
                if (block.kind === 'heading') {
                    const Tag = HEADINGS[Math.min(Math.max(block.level - 1, 0), HEADINGS.length - 1)] ?? 'h6'
                    return (
                        // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of one note, in their order
                        <Tag key={at} className="label">
                            {inline(block.text, String(at))}
                        </Tag>
                    )
                }
                if (block.kind === 'list') {
                    const Tag = block.ordered ? 'ol' : 'ul'
                    return (
                        // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of one note, in their order
                        <Tag key={at} className={block.ordered ? 'list-decimal pl-6' : 'list-disc pl-6'}>
                            {block.items.map((item, index) => (
                                // biome-ignore lint/suspicious/noArrayIndexKey: the items of one list, in their order
                                <li key={index}>{inline(item, `${at}-${index}`)}</li>
                            ))}
                        </Tag>
                    )
                }
                // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of one note, in their order
                return <p key={at}>{inline(block.text, String(at))}</p>
            })}
        </div>
    )
}
