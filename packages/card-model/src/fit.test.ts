// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { fitToBudget } from './fit.ts'
import type { CardDocument, RenderedBlock } from './types.ts'

const doc = (blocks: RenderedBlock[]): CardDocument => ({
    cardKey: 'release:r',
    event: 'release.ready',
    rev: 1,
    locale: 'en',
    grantUrl: 'https://grant.example.com/r',
    blocks,
    fallbackText: 'x',
    warnings: []
})

const header: RenderedBlock = { type: 'header', title: 'Ready' }
const text: RenderedBlock = { type: 'text', text: [{ text: 'x'.repeat(900) }] }
const list: RenderedBlock = {
    type: 'list',
    items: Array.from({ length: 8 }, (_, i) => [{ text: `item ${i}` }]),
    more: 0
}
const facts: RenderedBlock = {
    type: 'facts',
    items: Array.from({ length: 8 }, (_, i) => ({ label: `L${i}`, value: `V${i}`, mono: false }))
}
const actions: RenderedBlock = {
    type: 'actions',
    buttons: [
        { label: 'Deploy', style: 'primary', recommended: true, payload: { op: 'run', rev: 1 }, url: null }
    ]
}
const grantLink: RenderedBlock = {
    type: 'links',
    items: [
        { label: 'Notes', url: 'https://example.com/notes', kind: 'release_notes' },
        { label: 'Open in Grant', url: 'https://grant.example.com/r', kind: 'open_in_grant' }
    ]
}

/** One unit per block, plus one per fact and list item: easy to reason about in tests. */
const cost = (blocks: RenderedBlock[]) =>
    blocks.reduce(
        (sum, block) =>
            sum +
            1 +
            (block.type === 'facts' ? block.items.length : block.type === 'list' ? block.items.length : 0),
        0
    )

describe('fitToBudget', () => {
    it('changes nothing when the card fits', () => {
        const card = doc([header, text, actions])

        expect(fitToBudget(card, cost, 100, 'Test')).toEqual({ blocks: card.blocks, warnings: [] })
    })

    it('removes images and context first, and nothing else when that is enough', () => {
        const blocks: RenderedBlock[] = [
            header,
            { type: 'image', url: 'https://cdn.example.com/a.png', alt: 'a' },
            text,
            { type: 'context', text: [{ text: 'small print' }] },
            actions
        ]
        const fitted = fitToBudget(doc(blocks), cost, 3, 'Test')

        expect(fitted.blocks).toEqual([header, text, actions])
        expect(fitted.warnings.map((w) => w.code)).toEqual(['CARD-206'])
    })

    it('shortens lists, then text, then facts before removing whole blocks', () => {
        const fitted = fitToBudget(doc([header, list, text, facts, actions, grantLink]), cost, 15, 'Test')
        const [, shortList, shortText, shortFacts] = fitted.blocks as [
            RenderedBlock,
            Extract<RenderedBlock, { type: 'list' }>,
            Extract<RenderedBlock, { type: 'text' }>,
            Extract<RenderedBlock, { type: 'facts' }>
        ]

        expect(fitted.blocks.map((block) => block.type)).toEqual([
            'header',
            'list',
            'text',
            'facts',
            'actions',
            'links'
        ])
        expect(shortList.items).toHaveLength(3)
        expect(shortList.more).toBe(5)
        expect(shortText.text[0]?.text.length).toBeLessThanOrEqual(500)
        expect(shortFacts.items.at(-1)).toEqual({
            label: 'More',
            value: 'More',
            mono: false,
            href: 'https://grant.example.com/r'
        })
    })

    it('shortens a block of 6 facts too, "More" included', () => {
        const six: RenderedBlock = {
            ...facts,
            items: (facts as Extract<RenderedBlock, { type: 'facts' }>).items.slice(0, 6)
        }
        const fitted = fitToBudget(doc([header, six, actions]), cost, 8, 'Test')
        const shortFacts = fitted.blocks[1] as Extract<RenderedBlock, { type: 'facts' }>

        expect(fitted.blocks.map((block) => block.type)).toEqual(['header', 'facts', 'actions'])
        expect(shortFacts.items.map((fact) => fact.label)).toEqual(['L0', 'L1', 'L2', 'L3', 'More'])
    })

    it('removes a links block left with no link, never an empty one', () => {
        const custom: RenderedBlock = {
            type: 'links',
            items: [{ label: 'Dashboard', url: 'https://grafana.example.com/d/1' }]
        }

        expect(fitToBudget(doc([header, actions, custom]), cost, 1, 'Test').blocks).toEqual([header, actions])
    })

    it('never removes the header, status, buttons or the link back to Grant', () => {
        const status: RenderedBlock = { type: 'status', status: 'running', label: 'Running' }
        const fitted = fitToBudget(
            doc([header, status, list, text, facts, actions, grantLink]),
            cost,
            1,
            'Test'
        )

        expect(fitted.blocks.map((block) => block.type)).toEqual(['header', 'status', 'actions', 'links'])
        expect(
            (fitted.blocks.at(-1) as Extract<RenderedBlock, { type: 'links' }>).items.map((l) => l.kind)
        ).toEqual(['open_in_grant'])
    })
})
