// SPDX-License-Identifier: Apache-2.0
// Each thing a card is told carries its id, and the id's parameters say nothing the English does not.

import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { BUTTONS, FIXTURES } from './cards.fixtures.ts'
import { fitToBudget } from './fit.ts'
import { type CardInput, renderCard } from './render.ts'
import type { CardEvent, CardIssue, CardTemplate } from './types.ts'
import { validateCardTemplate } from './validate.ts'

const refs = {
    actions: ['deploy', 'notify'],
    environments: ['staging', 'production'],
    actionEnvironments: new Map([['deploy', ['staging', 'production']]])
}

function expectSaid(found: readonly CardIssue[], id: string, params?: Record<string, unknown>) {
    const words = found.map((issue) => issue.words)

    expect(words).toContainEqual(params ? { id, params } : { id })
    expect(found.flatMap(untold)).toEqual([])
}

const text = { type: 'text', text: 'a' }
const times = <T>(count: number, item: T) => Array.from({ length: count }, () => item)
const button = (item: Record<string, unknown>) => [{ type: 'actions', items: [item] }]
const folded = (blocks: unknown, rest: Record<string, unknown> = {}) => [
    { type: 'collapsible', title: 'x', blocks, ...rest }
]

interface Refused {
    id: string
    blocks: unknown
    params?: Record<string, unknown>
    event?: CardEvent
}

const REFUSED: Refused[] = [
    { id: 'CARD-100', blocks: [{ type: 'table' }], params: { type: 'table' } },
    { id: 'CARD-101.text', blocks: [{ type: 'text', text: 1 }], params: { path: 'blocks[0].text' } },
    { id: 'CARD-101.text', blocks: button({ op: 'run', actionId: 1 }), params: { path: 'actionId' } },
    {
        id: 'CARD-101.property',
        blocks: [{ type: 'divider', color: 'red' }],
        params: { key: 'color', type: 'divider' }
    },
    { id: 'CARD-101.needs', blocks: [{ type: 'text' }], params: { key: 'text', type: 'text' } },
    { id: 'CARD-101.cannot_hold', blocks: folded([{ type: 'divider' }]), params: { type: 'divider' } },
    {
        id: 'CARD-101.facts',
        blocks: [{ type: 'facts', items: times(11, { label: 'a', value: 'b' }) }],
        params: { max: 10 }
    },
    { id: 'CARD-101.fact_needs', blocks: [{ type: 'facts', items: ['a'] }] },
    {
        id: 'CARD-101.fact_property',
        blocks: [{ type: 'facts', items: [{ label: 'a', value: 'b', color: 'red' }] }],
        params: { key: 'color' }
    },
    { id: 'CARD-101.include_fields', blocks: [{ type: 'facts', includeReleaseFields: 1 }] },
    {
        id: 'CARD-101.source',
        blocks: [{ type: 'list', source: 'files' }],
        params: { sources: ['changes', 'authors', 'pullRequests', 'approvals', 'custom'] }
    },
    {
        id: 'CARD-101.max_items',
        blocks: [{ type: 'list', source: 'changes', maxItems: 0 }],
        params: { max: 50 }
    },
    { id: 'CARD-101.custom_items', blocks: [{ type: 'list', source: 'custom' }], params: { max: 20 } },
    { id: 'CARD-101.items_custom', blocks: [{ type: 'list', source: 'changes', items: ['a'] }] },
    {
        id: 'CARD-101.count_source',
        blocks: folded([text], { countSource: 'files' }),
        params: { sources: ['changes', 'authors', 'pullRequests', 'approvals', 'custom'] }
    },
    { id: 'CARD-101.preview', blocks: folded([text], { preview: 9 }), params: { max: 3 } },
    { id: 'CARD-101.folded_blocks', blocks: folded([]), params: { max: 5 } },
    { id: 'CARD-101.buttons', blocks: [{ type: 'actions', items: [] }], params: { max: 10 } },
    {
        id: 'CARD-101.button_op',
        blocks: button({ op: 'stop' }),
        params: { ops: ['run', 'request', 'approve', 'reject', 'cancel'] }
    },
    {
        id: 'CARD-101.button_property',
        blocks: button({ op: 'run', color: 'red' }),
        params: { key: 'color' }
    },
    { id: 'CARD-101.links', blocks: [{ type: 'links', items: [] }], params: { max: 5 } },
    {
        id: 'CARD-101.link_shape',
        blocks: [{ type: 'links', items: [1] }],
        params: { kinds: ['release_notes', 'build_log', 'run_log', 'open_in_grant'] }
    },
    { id: 'CARD-101.empty', blocks: [] },
    { id: 'CARD-102', blocks: times(31, text), params: { max: 30 } },
    { id: 'CARD-103', blocks: folded(folded([text])) },
    { id: 'CARD-104', blocks: [{ type: 'image', url: 'http://a.example', alt: 'a' }] },
    { id: 'CARD-105', blocks: [{ type: 'image', url: 'https://a.example/a.png', alt: ' ' }] },
    { id: 'CARD-106', blocks: button({ op: 'run', actionId: 'gone' }), params: { name: 'gone' } },
    {
        id: 'CARD-106',
        blocks: button({ op: 'run', actionId: 'notify', environmentId: 'qa' }),
        params: { name: 'qa' }
    },
    {
        id: 'CARD-107',
        blocks: button({ op: 'approve', actionId: 'notify' }),
        params: { op: 'approve', event: 'release.ready' }
    },
    { id: 'CARD-108.https', blocks: [{ type: 'links', items: [{ label: 'a', url: 'http://a.example' }] }] },
    { id: 'CARD-108.host', blocks: [{ type: 'links', items: [{ label: 'a', url: '/{{ release.tag }}' }] }] },
    {
        id: 'CARD-109.remove',
        blocks: [
            { type: 'header', title: 'a' },
            { type: 'header', title: 'b' }
        ]
    },
    {
        id: 'CARD-110',
        blocks: button({ op: 'run', actionId: 'deploy' }),
        params: { action: 'deploy', environments: ['`staging`', '`production`'] }
    },
    { id: 'TPL-110.item', blocks: [{ type: 'text', text: '{{ item.name }}' }] },
    // What the template engine says is carried as it is said.
    { id: 'TPL-101', blocks: [{ type: 'text', text: '{{ }}' }] }
]

describe('what a card’s check says', () => {
    it.each(REFUSED)('names $id', ({ id, blocks, params, event }) => {
        expectSaid(validateCardTemplate({ event: event ?? 'release.ready', blocks }, refs), id, params)
    })
})

const typical = (FIXTURES.find((fixture) => fixture.name === 'typical') as (typeof FIXTURES)[number]).input

function rendered(blocks: unknown, more: Partial<CardInput> = {}) {
    const template = {
        event: 'release.ready',
        channel: null,
        releaseTypes: [],
        updateMode: 'in_place',
        blocks
    } as CardTemplate

    return renderCard(template, { ...typical('release.ready'), ...more }).warnings
}

const link = (url: string, label = 'a') => [{ type: 'links', items: [{ label, url }] }]
const image = (url: string, alt: string) => [{ type: 'image', url, alt }]
const urls = (more: Partial<CardInput['urls']>) => ({
    urls: { openInGrant: 'https://grant.example/r/1', ...more }
})

interface Cut extends Refused {
    more?: Partial<CardInput>
}

const CUT: Cut[] = [
    {
        id: 'CARD-109.left_out',
        blocks: [
            { type: 'header', title: 'a' },
            { type: 'header', title: 'b' }
        ]
    },
    { id: 'CARD-200', blocks: [{ type: 'header', title: 'a'.repeat(500) }] },
    { id: 'CARD-200', blocks: [{ type: 'text', text: 'a'.repeat(10_000) }] },
    {
        id: 'CARD-201',
        blocks: [{ type: 'actions', items: 'auto' }],
        more: { buttons: { auto: BUTTONS.seven } }
    },
    {
        id: 'CARD-203',
        blocks: [{ type: 'facts', includeReleaseFields: true }],
        more: { releaseFields: times(25, { label: 'a', value: 'b' }) },
        params: { max: 9 }
    },
    {
        id: 'CARD-208.value',
        blocks: [{ type: 'text', text: '{{ release.tag | truncate(1.5) }}' }],
        params: undefined
    },
    { id: 'CARD-208.url', blocks: link('https://a.example/{{ release.tag | truncate(-1) }}') },
    { id: 'CARD-208.url_shape', blocks: link('{{ release.tag }}') },
    { id: 'CARD-208.url_long', blocks: link(`https://a.example/${'a'.repeat(4000)}`), params: { max: 2000 } },
    {
        id: 'CARD-208.https_link',
        blocks: [{ type: 'links', items: ['release_notes'] }],
        more: urls({ releaseNotes: 'http://a.example' }),
        params: { label: 'Release notes' }
    },
    {
        id: 'CARD-208.grant_link',
        blocks: [{ type: 'links', items: ['open_in_grant'] }],
        more: urls({ openInGrant: 'ftp://grant.example' }),
        params: { label: 'Open in Grant' }
    },
    { id: 'CARD-208.no_label', blocks: link('https://a.example', '{{ release.nothing }}') },
    { id: 'CARD-208.no_alt', blocks: image('https://a.example/a.png', '{{ release.nothing }}') },
    {
        id: 'CARD-209',
        blocks: [text],
        more: { timezone: 'Mars/Olympus' },
        params: { zone: 'Mars/Olympus' }
    }
]

describe('what rendering a card says', () => {
    it.each(CUT)('names $id', ({ id, blocks, more, params }) => {
        const warnings = rendered(blocks, more)

        // A value that fails says so with the engine's code, or without one: whichever it was.
        const coded = warnings.find((warning) => warning.words?.id === `${id}_code`)
        if (coded) {
            expectSaid(warnings, `${id}_code`, { code: expect.stringMatching(/^TPL-/) })
            return
        }

        expectSaid(warnings, id, params)
    })

    it('names what is taken off a card that is too large for a platform', () => {
        const image = { type: 'image' as const, url: 'https://a.example/a.png', alt: 'a' }
        const doc = { locale: 'en', blocks: [{ type: 'divider' as const }, image] }
        const { warnings } = fitToBudget(doc as never, (blocks) => blocks.length, 1, 'Test')

        expectSaid(warnings, 'CARD-206.removed', { platform: 'Test' })
    })
})
