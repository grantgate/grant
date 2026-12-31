// SPDX-License-Identifier: Apache-2.0
// Fitting a card into a platform's budget (.plan/08 §12.2–§12.3, D-08.13). Content is reduced in a fixed
// order until the card fits; the header, status, buttons and the link back to Grant are never removed.

import { said } from '@grantgate/words'
import { strings } from './i18n.ts'
import { truncateRich } from './text.ts'
import type { CardDocument, CardIssue, RenderedBlock, RenderedChild } from './types.ts'

const TEXT_WHEN_SHORT = 500
const LIST_WHEN_SHORT = 3
const FACTS_WHEN_SHORT = 5

type Blocks = RenderedBlock[]

export const mapChildren = (blocks: Blocks, change: (child: RenderedChild) => RenderedChild): Blocks =>
    blocks.map((block) => {
        if (block.type === 'text' || block.type === 'list' || block.type === 'facts') {
            return change(block)
        }

        return block.type === 'collapsible' ? { ...block, blocks: block.blocks.map(change) } : block
    })

/** The reductions of 08 §12.3, in order. Each returns the blocks with less content. */
function steps(doc: CardDocument): Array<(blocks: Blocks) => Blocks> {
    const more = strings(doc.locale).moreFacts

    return [
        (blocks) => blocks.filter((block) => block.type !== 'image'),
        (blocks) => blocks.filter((block) => block.type !== 'context'),
        (blocks) =>
            mapChildren(blocks, (child) =>
                child.type === 'list' && child.items.length > LIST_WHEN_SHORT
                    ? {
                          ...child,
                          items: child.items.slice(0, LIST_WHEN_SHORT),
                          more: child.more + child.items.length - LIST_WHEN_SHORT
                      }
                    : child
            ),
        (blocks) =>
            blocks
                .map((block) =>
                    block.type === 'collapsible'
                        ? { ...block, blocks: block.blocks.slice(0, block.preview) }
                        : block
                )
                .filter((block) => block.type !== 'collapsible' || block.blocks.length > 0),
        (blocks) =>
            mapChildren(blocks, (child) =>
                child.type === 'text'
                    ? { ...child, text: truncateRich(child.text, TEXT_WHEN_SHORT).text }
                    : child
            ),
        (blocks) =>
            mapChildren(blocks, (child) =>
                // At most 5 widgets, "More" included, so a block of 6 facts shrinks too.
                child.type === 'facts' && child.items.length > FACTS_WHEN_SHORT
                    ? {
                          ...child,
                          items: [
                              ...child.items.slice(0, FACTS_WHEN_SHORT - 1),
                              { label: more, value: more, mono: false, href: doc.grantUrl }
                          ]
                      }
                    : child
            ),
        (blocks) => blocks.filter((block) => block.type !== 'divider'),
        // Last resort: drop removable blocks from the end, then every link except the one back to Grant.
        (blocks) => {
            const removable = new Set<RenderedBlock['type']>(['text', 'list', 'facts', 'collapsible'])
            const out = [...blocks]

            for (let i = out.length - 1; i >= 0; i--) {
                if (removable.has((out[i] as RenderedBlock).type)) {
                    out.splice(i, 1)
                    return out
                }
            }

            // A links block left with no link goes too: Slack and Chat refuse an empty button row.
            return out
                .map((block) =>
                    block.type === 'links'
                        ? { ...block, items: block.items.filter((link) => link.kind === 'open_in_grant') }
                        : block
                )
                .filter((block) => block.type !== 'links' || block.items.length > 0)
        }
    ]
}

/**
 * Reduces the card until `cost(blocks) <= budget`. The last step repeats until nothing removable is left;
 * a card of only protected blocks is returned as it is, since every budget fits one.
 */
export function fitToBudget(
    doc: CardDocument,
    cost: (blocks: Blocks) => number,
    budget: number,
    platform: string
): { blocks: Blocks; warnings: CardIssue[] } {
    let blocks = doc.blocks
    const all = steps(doc)
    const last = all.at(-1) as (blocks: Blocks) => Blocks

    for (const step of all) {
        if (cost(blocks) <= budget) {
            break
        }

        blocks = step(blocks)
    }

    for (let guard = 0; cost(blocks) > budget && guard < 100; guard++) {
        const next = last(blocks)

        if (JSON.stringify(next) === JSON.stringify(blocks)) {
            break
        }

        blocks = next
    }

    return {
        blocks,
        warnings:
            blocks === doc.blocks
                ? []
                : [
                      {
                          code: 'CARD-206',
                          ...said('CARD-206.removed', {
                              params: { platform },
                              message: `Card was larger than ${platform} allows; some blocks were removed`
                          })
                      }
                  ]
    }
}

/** Of a platform's card in webhook mode, which has no buttons that act. */
export const linksOnly = () =>
    said('CARD-301', {
        message: 'Interactive buttons are not available in webhook mode; buttons open Grant instead'
    })
